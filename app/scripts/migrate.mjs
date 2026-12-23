import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultMigrationsDir = path.resolve(__dirname, "../database/migrations");

// Stable 64-bit advisory lock key dedicated to Mirasa schema migrations.
export const MIGRATION_ADVISORY_LOCK_KEY = "7020261221001";

export function computeMigrationSha256(sql) {
  return createHash("sha256").update(sql, "utf8").digest("hex");
}

export function loadMigrationFiles(dir = defaultMigrationsDir) {
  const filenames = readdirSync(dir)
    .filter((f) => f.endsWith(".sql"))
    .sort();

  return filenames.map((filename) => {
    const fullPath = path.join(dir, filename);
    const sql = readFileSync(fullPath, "utf8");
    return {
      version: filename,
      fullPath,
      sql,
      sha256: computeMigrationSha256(sql),
    };
  });
}

export async function ensureMigrationTable(client) {
  await client.query("BEGIN");
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        version    text PRIMARY KEY,
        sha256     text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now()
      );
    `);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  }
}

export async function runMigrations({
  databaseUrl = process.env.MIGRATION_DATABASE_URL || process.env.DATABASE_URL,
  dir = defaultMigrationsDir,
  logger = console,
  client: injectedClient,
} = {}) {
  if (!injectedClient && !databaseUrl) {
    throw new Error(
      "MIGRATION_DATABASE_URL (or DATABASE_URL) is required to run migrations.",
    );
  }

  const ownsClient = !injectedClient;
  const client = injectedClient ?? new Client({ connectionString: databaseUrl });
  if (ownsClient) {
    await client.connect();
  }

  let lockAcquired = false;
  try {
    await client.query("SELECT pg_advisory_lock($1::bigint)", [
      MIGRATION_ADVISORY_LOCK_KEY,
    ]);
    lockAcquired = true;

    await ensureMigrationTable(client);

    const appliedRes = await client.query(
      "SELECT version, sha256 FROM schema_migrations ORDER BY version ASC",
    );
    const applied = new Map(
      appliedRes.rows.map((r) => [
        String(r.version),
        String(r.sha256 ?? "").trim(),
      ]),
    );

    const migrations = loadMigrationFiles(dir);

    let newlyApplied = 0;
    let skipped = 0;

    for (const migration of migrations) {
      if (applied.has(migration.version)) {
        const recorded = applied.get(migration.version);
        if (recorded !== migration.sha256) {
          throw new Error(
            `Migration checksum mismatch for ${migration.version}: recorded=${recorded}, current=${migration.sha256}. Never edit applied migrations.`,
          );
        }
        logger.log(`SKIP (verified): ${migration.version}`);
        skipped += 1;
        continue;
      }

      await client.query("BEGIN");
      try {
        await client.query(migration.sql);
        await client.query(
          "INSERT INTO schema_migrations (version, sha256) VALUES ($1, $2)",
          [migration.version, migration.sha256],
        );
        await client.query("COMMIT");
        newlyApplied += 1;
        logger.log(
          `APPLIED: ${migration.version} (sha256=${migration.sha256.slice(0, 12)})`,
        );
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    logger.log(
      `Migrations complete: ${newlyApplied} applied, ${skipped} verified/skipped.`,
    );
    return { newlyApplied, skipped, total: migrations.length };
  } finally {
    if (lockAcquired) {
      await client
        .query("SELECT pg_advisory_unlock($1::bigint)", [
          MIGRATION_ADVISORY_LOCK_KEY,
        ])
        .catch(() => undefined);
    }
    if (ownsClient) {
      await client.end();
    }
  }
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isMain) {
  runMigrations().catch((err) => {
    console.error("Migration failed:", err);
    process.exit(1);
  });
}
