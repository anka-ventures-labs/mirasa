import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  computeMigrationSha256,
  loadMigrationFiles,
  runMigrations,
} from "../scripts/migrate.mjs";

const migrationsDir = path.resolve(__dirname, "../database/migrations");

describe("SQL migrations and runner", () => {
  it("preserves the three sequential PR1 migration files and supports append-only PR2 migrations", () => {
    const files = loadMigrationFiles(migrationsDir);
    expect(files.length).toBeGreaterThanOrEqual(5);
    expect(files.slice(0, 3).map((f) => f.version)).toEqual([
      "001_core_auth_consent.sql",
      "002_listings_media_questions_outbox.sql",
      "003_pr1_roles_grants.sql",
    ]);

    const pr1CombinedSql = files
      .slice(0, 3)
      .map((f) => f.sql)
      .join("\n");
    // PR1 tables present
    for (const table of [
      "accounts",
      "identity_claims",
      "app_config",
      "rate_limits",
      "audit_events",
      "ops_tokens",
      "ba_user",
      "ba_session",
      "ba_account",
      "ba_verification",
      "ba_rate_limit",
      "consent_receipts",
      "listings",
      "listing_private",
      "listing_fields",
      "listing_facts",
      "tour_bundles",
      "listing_media",
      "listing_faq",
      "listing_dossiers",
      "public_listings_view",
      "leads",
      "listing_questions",
      "question_askers",
      "notification_outbox",
    ]) {
      expect(pr1CombinedSql).toContain(table);
    }

    // PR2 / PR3 tables intentionally excluded from PR1 files 001..003 (§8.1)
    for (const deferredTable of [
      "CREATE TABLE entitlement_balances",
      "CREATE TABLE entitlement_ledger",
      "CREATE TABLE referral_attributions",
      "CREATE TABLE llm_budget_days",
      "CREATE TABLE conversations",
      "CREATE TABLE turns",
      "CREATE TABLE listing_drafts",
      "CREATE TABLE media_assets",
      "CREATE TABLE tour_jobs",
    ]) {
      expect(pr1CombinedSql).not.toContain(deferredTable);
    }

    // Nullable draft_id without FK until PR3 (§8.1)
    expect(pr1CombinedSql).toMatch(/draft_id\s+uuid,/);
    // Unique provider/account pair on ba_account (§3.1)
    expect(pr1CombinedSql).toContain("UNIQUE (provider_id, account_id)");
    // Least-privilege roles (§3.1)
    for (const role of [
      "mirasa_owner",
      "mirasa_migrate",
      "mirasa_auth",
      "mirasa_app",
      "mirasa_ops",
    ]) {
      expect(pr1CombinedSql).toContain(role);
    }
  });

  it("is idempotent on repeat runs and rejects tampered applied migration hashes", async () => {
    const expectedCount = loadMigrationFiles(migrationsDir).length;
    const applied = new Map<string, string>();
    const executedSql: string[] = [];

    const mockClient = {
      async query(sql: string, params?: unknown[]) {
        const trimmed = sql.trim();
        if (
          trimmed.startsWith("SELECT pg_advisory_lock") ||
          trimmed.startsWith("SELECT pg_advisory_unlock") ||
          trimmed === "BEGIN" ||
          trimmed === "COMMIT" ||
          trimmed === "ROLLBACK" ||
          trimmed.startsWith("CREATE TABLE IF NOT EXISTS schema_migrations")
        ) {
          return { rows: [] };
        }
        if (trimmed.startsWith("SELECT version, sha256 FROM schema_migrations")) {
          return {
            rows: [...applied.entries()].map(([version, sha256]) => ({
              version,
              sha256,
            })),
          };
        }
        if (trimmed.startsWith("INSERT INTO schema_migrations")) {
          const [version, sha256] = params as [string, string];
          applied.set(version, sha256);
          return { rows: [] };
        }
        executedSql.push(trimmed);
        return { rows: [] };
      },
    };

    const silentLogger = { log: () => undefined };

    // First run applies all migrations
    const first = await runMigrations({
      client: mockClient,
      dir: migrationsDir,
      logger: silentLogger,
    });
    expect(first).toEqual({
      newlyApplied: expectedCount,
      skipped: 0,
      total: expectedCount,
    });
    expect(executedSql).toHaveLength(expectedCount);

    // Second run is a clean no-op
    const second = await runMigrations({
      client: mockClient,
      dir: migrationsDir,
      logger: silentLogger,
    });
    expect(second).toEqual({
      newlyApplied: 0,
      skipped: expectedCount,
      total: expectedCount,
    });
    expect(executedSql).toHaveLength(expectedCount);

    // Tampered recorded hash causes runner to refuse cleanly
    applied.set("001_core_auth_consent.sql", computeMigrationSha256("tampered"));
    await expect(
      runMigrations({
        client: mockClient,
        dir: migrationsDir,
        logger: silentLogger,
      }),
    ).rejects.toThrow(/checksum mismatch/i);
  });
});
