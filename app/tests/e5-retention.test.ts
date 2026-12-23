/**
 * Slice E5 gates (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §6.6), migration 021.
 *
 * Runs on a real PostgreSQL 17 cluster with the real login roles, plus the in-memory
 * object store with versioning switched on for the private bucket. The sweep connects as
 * mirasa_ops, the intake and upload services as mirasa_app.
 * Skipped without PG17 binaries locally; required when CI or MIRASA_REQUIRE_PG17=1.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { POST as cronRoute } from "@/app/api/cron/retention/route";
import { GET as runsRoute } from "@/app/api/ops/retention/runs/route";
import { closeAllPools } from "@/lib/db/pool";
import { getDraftDetail, getOrCreateOpenDraft, submitDraftAsJob } from "@/lib/intake/service";
import { OPS_INGRESS_HEADER } from "@/lib/ops/auth";
import { handleOpsHealthGet } from "@/lib/ops/health";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { handleRetentionCronPost } from "@/lib/retention/cron-handler";
import { purgeDraftObjects } from "@/lib/retention/objects";
import { handleOpsRetentionRunsGet } from "@/lib/retention/ops-runs-handler";
import { runRetentionSweep, type RetentionSweepResult } from "@/lib/retention/worker";
import { MemoryStorageDriver } from "@/lib/storage";
import {
  abortMultipartUploadAsset,
  completeMultipartUploadAsset,
  createMultipartUploadAsset,
  listDraftAssets,
  signMultipartUploadPart,
} from "@/lib/uploads/service";
import { createPgTurnStore } from "@/lib/turn/store";
import { createPgIntakeTurnStore } from "@/lib/mira/skills/intake";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";

const PG_BINS = [
  process.env.PG17_BIN,
  process.env.PG_BIN,
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
].filter((d): d is string => Boolean(d));
const pgBin = (name: string) => PG_BINS.map((d) => path.join(d, name)).find((p) => existsSync(p)) ?? null;
const PG_AVAILABLE = Boolean(pgBin("initdb") && pgBin("pg_ctl") && pgBin("psql"));
if (!PG_AVAILABLE) {
  if (process.env.CI || process.env.MIRASA_REQUIRE_PG17 === "1") {
    throw new Error("PostgreSQL 17 binaries are required for the E5 retention gates.");
  }
  console.warn("[e5-retention] PostgreSQL 17 not found; skipping.");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      srv.close(() => resolve(addr.port));
    });
  });
}

const MIGRATIONS = path.resolve(__dirname, "../database/migrations");
const BASELINE = "012_app_grants_tighten.sql";
const E5 = "021_retention.sql";
const silent = { log: () => undefined };
const PRIVATE = "e5-private";
const PUBLIC = "e5-public";
const CRON_SECRET = "e5-test-cron-secret-0123456789abcdef";
const INGRESS = "e5-test-ingress-secret-0123456789abcdef";
const DIGEST = "d".repeat(64);
const DENIED = { code: "42501" };
const TERMINAL = { code: "23000" };
const CLASSES = ["R1", "R2", "R3", "R4", "R5", "R6", "R7"] as const;
type Class = (typeof CLASSES)[number];

describe.skipIf(!PG_AVAILABLE)("E5 retention on real PG17", () => {
  const saved = { ...process.env };
  let rootDir = "";
  let dataDir = "";
  let url: (user: string, db?: string) => string;
  const pools: Pool[] = [];
  let db: Pool; // superuser: seeding and assertions only
  let app: Pool;
  let ops: Pool;
  let owner: Pool; // migration role, owns every object
  let listingId = "";
  let ownerId = "";
  const storage = new MemoryStorageDriver({ versionedBuckets: [PRIVATE] });

  const pool = (user: string, name = "mirasa", max = 5) => {
    const p = new Pool({ connectionString: url(user, name), max });
    pools.push(p);
    return p;
  };

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-e5-"));
    dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(sock, { mode: 0o700 });
    const port = await freePort();
    execFileSync(pgBin("initdb")!, ["-D", dataDir, "-U", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust"], { stdio: "pipe" });
    writeFileSync(
      path.join(dataDir, "postgresql.auto.conf"),
      [`listen_addresses = '127.0.0.1'`, `port = ${port}`, `unix_socket_directories = '${sock}'`, "max_connections = 80", "fsync = off", "synchronous_commit = off", "full_page_writes = off"].join("\n") + "\n",
    );
    execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-l", path.join(rootDir, "pg.log"), "-w", "start"], { stdio: "pipe" });
    const psql = (name: string, sql: string) =>
      execFileSync(pgBin("psql")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-d", name, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
    psql("postgres", `CREATE ROLE mirasa_owner NOLOGIN; CREATE ROLE mirasa_migrate LOGIN IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN; CREATE ROLE mirasa_ops LOGIN; CREATE ROLE mirasa_auth LOGIN;`);
    for (const name of ["mirasa", "mirasa_upgrade"]) {
      psql("postgres", `CREATE DATABASE ${name} OWNER mirasa_owner`);
      psql(name, "CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");
    }
    url = (user, name = "mirasa") => `postgresql://${user}@127.0.0.1:${port}/${name}`;
    await runMigrations({ databaseUrl: url("mirasa_migrate"), dir: MIGRATIONS, logger: silent });
    db = pool("mirasa_super");
    app = pool("mirasa_app");
    ops = pool("mirasa_ops");
    owner = pool("mirasa_migrate", "mirasa", 2);
    Object.assign(process.env, {
      DATABASE_URL: url("mirasa_app"),
      OPS_DATABASE_URL: url("mirasa_ops"),
      CRON_SECRET,
      OPS_INGRESS_SECRET: INGRESS,
      S3_BUCKET_PRIVATE: PRIVATE,
      S3_BUCKET_PUBLIC: PUBLIC,
    });
    ownerId = await account();
    listingId = await listing(ownerId);
    await storage.putObject({ bucket: PUBLIC, key: "public/listings/e5/photo.webp", body: "public", contentType: "image/webp" });
    await storage.putObject({ bucket: PRIVATE, key: "private/bundles/e5/site.json", body: "{}", contentType: "application/json" });
  }, 120_000);

  afterAll(async () => {
    await closeAllPools();
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved);
    if (dataDir) {
      try {
        execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
      } catch {
        /* never started */
      }
    }
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  // -------------------------------------------------------------------------
  // Seeding
  // -------------------------------------------------------------------------
  async function one<T = string>(sql: string, params: unknown[] = [], p: Pool = db): Promise<T> {
    const res = await p.query({ text: sql, values: params, rowMode: "array" });
    return res.rows[0]?.[0] as T;
  }

  async function account(p: Pool = db): Promise<string> {
    const id = await one(`INSERT INTO public.accounts (email, status) VALUES ($1, 'verified') RETURNING id`, [`${randomUUID()}@example.com`], p);
    await p.query(`SELECT public.entitlement_grant($1, 'tour_credit', 1, 'operator', $2)`, [id, `e5-tour:${id}`]);
    await p.query(`SELECT public.entitlement_grant($1, 'chat_message', 10, 'operator', $2)`, [id, `e5-chat:${id}`]);
    return id;
  }

  const listing = (accountId: string, p: Pool = db) => {
    const slug = `e5-${randomUUID().slice(0, 8)}`;
    return one(
      `INSERT INTO public.listings (slug, owner_account_id, site_id, status, title, property_type, dossier_version)
       VALUES ($1, $2, $1, 'published', $1, 'ResidentialLease', 1) RETURNING id`,
      [slug, accountId],
      p,
    );
  };

  interface Draft { id: string; accountId: string; prefix: string; keys: string[]; uploadId: string }

  /** A draft with two photos (one overwritten, one deleted, so versions and a marker exist) and an unrecorded upload. */
  async function draft(age: string): Promise<Draft> {
    const accountId = await account();
    const id = await one(
      `INSERT INTO public.listing_drafts (account_id, payload_json, total_bytes, updated_at)
       VALUES ($1, '{"location":{"unit":"SECRET-1615"}}', 8, now() - $2::interval) RETURNING id`,
      [accountId, age],
    );
    const prefix = `private/drafts/${id}/`;
    const keys: string[] = [];
    for (let i = 0; i < 2; i += 1) {
      const assetId = randomUUID();
      const key = `${prefix}${assetId}.jpg`;
      keys.push(key);
      await db.query(
        `INSERT INTO public.media_assets (id, draft_id, account_id, kind, s3_key, original_filename, declared_mime, size_bytes, sha256, status, created_at, completed_at)
         VALUES ($1, $2, $3, 'photo', $4, 'my flat.jpg', 'image/jpeg', 4, $5, 'uploaded', now() - $6::interval, now() - $6::interval)`,
        [assetId, id, accountId, key, DIGEST, age],
      );
      await storage.putObject({ bucket: PRIVATE, key, body: "old", contentType: "image/jpeg" });
      await storage.putObject({ bucket: PRIVATE, key, body: "new", contentType: "image/jpeg" });
    }
    await storage.deleteObject({ bucket: PRIVATE, key: keys[1]! });
    const upload = await storage.createMultipartUpload({ bucket: PRIVATE, key: keys[0]!, contentType: "image/jpeg" });
    return { id, accountId, prefix, keys, uploadId: upload.uploadId };
  }

  async function job(kind: "published" | "rejected", age: string): Promise<Draft & { jobId: string }> {
    const d = await draft(age);
    const jobId = randomUUID();
    const submitted = await app.query(`SELECT outcome FROM public.tour_job_submit($1, $2, $3, $4, $5, true)`, [
      d.accountId, d.id, `e5:${d.id}`,
      JSON.stringify({ schema: "mirasa.intake/1", job_id: jobId, draft_id: d.id, site: { address: "SECRET-STREET 12" }, trace: { notes: "SECRET-NOTE" }, media: [{ s3_key: d.keys[0] }] }),
      DIGEST,
    ]);
    expect(submitted.rows[0]).toEqual({ outcome: "submitted" });
    if (kind === "rejected") {
      const res = await ops.query(`SELECT outcome FROM public.tour_job_transition($1, 1, 'rejected', 'operator', 'e5', 'duplicate')`, [jobId]);
      expect(res.rows[0].outcome).toBe("transitioned");
      await db.query(`UPDATE public.tour_jobs SET closed_at = now() - $2::interval WHERE id = $1`, [jobId, age]);
    } else {
      await db.query(`UPDATE public.tour_jobs SET status = 'published', published_at = now() - $2::interval, closed_at = now() - $2::interval WHERE id = $1`, [jobId, age]);
    }
    return { ...d, jobId };
  }

  const lead = (createdAt: string, p: Pool = db, lid = listingId) =>
    one(
      `INSERT INTO public.leads (listing_id, visitor_id, name, phone_e164, source, consent_notice_version, consent_notice_digest, consented_at, contact_hash, created_at)
       VALUES ($1, gen_random_uuid(), 'Lan SECRET', '+84911111111', 'page_form', 'v1', $2, $3::timestamptz, $4, $3::timestamptz) RETURNING id`,
      [lid, DIGEST, createdAt, randomBytes(32)],
      p,
    );
  const ago = async (interval: string) => (await one<Date>(`SELECT now() - $1::interval`, [interval])).toISOString();

  async function question(asked: string, askers: string[]): Promise<{ id: string; askerKeys: string[]; tokenHash: string; faqId: string }> {
    const id = await one(
      `INSERT INTO public.listing_questions (listing_id, question_text, dedupe_hash, status, answer_text, first_asked_at)
       VALUES ($1, 'SECRET question', $2, 'answered', 'SECRET answer', now() - $3::interval) RETURNING id`,
      [listingId, randomBytes(32), asked],
    );
    const askerKeys: string[] = [];
    for (const age of askers) {
      const key = `v:${randomUUID()}`;
      askerKeys.push(key);
      await db.query(
        `INSERT INTO public.question_askers (question_id, asker_key, visitor_id, notify_email, asked_at) VALUES ($1, $2, gen_random_uuid(), 'secret@example.com', now() - $3::interval)`,
        [id, key, age],
      );
      await db.query(
        `INSERT INTO public.notification_outbox (recipient_address, channel, template, payload, dedupe_key, status, claim_id)
         VALUES ('secret@example.com', 'email', 'asker_answer', $1, $2, 'sending', gen_random_uuid())`,
        [JSON.stringify({ question_id: id, asker_key: key }), `asker_answer:${id}:${key}:v1`],
      );
    }
    const faqId = await one(
      `INSERT INTO public.listing_faq (listing_id, question_vi, answer_vi, source_question_id, status) VALUES ($1, 'Public Q', 'Public A', $2, 'published') RETURNING id`,
      [listingId, id],
    );
    await db.query(`UPDATE public.listing_questions SET answer_faq_id = $2 WHERE id = $1`, [id, faqId]);
    return { id, askerKeys, tokenHash: await token(id, "-1 day"), faqId };
  }

  async function token(questionId: string, expiredFor: string): Promise<string> {
    const hash = randomBytes(32).toString("hex");
    await db.query(
      `INSERT INTO public.question_reply_tokens (token_hash, question_id, listing_id, owner_account_id, created_at, expires_at)
       VALUES ($1, $2, $3, $4, now() - interval '60 days', now() - $5::interval)`,
      [hash, questionId, listingId, ownerId, expiredFor],
    );
    return hash;
  }

  /** A charged, settled turn with its usage event; or an admitted one with both still open. */
  async function turn(age: string, status: "committed" | "admitted" = "committed", target: { draftId?: string } = {}) {
    const accountId = await account();
    const conversationId = await one(
      target.draftId
        ? `INSERT INTO public.conversations (account_id, draft_id, surface, skill) VALUES ($1, $2, 'intake', 'mira.intake') RETURNING id`
        : `INSERT INTO public.conversations (account_id, listing_id) VALUES ($1, $2) RETURNING id`,
      [accountId, target.draftId ?? listingId],
    );
    const id = randomUUID();
    const hold = await one(`SELECT hold_id FROM public.entitlement_reserve($1, 'chat_message', $2, 1, 600)`, [accountId, `chat_turn:${id}`]);
    const done = status === "committed";
    if (done) await db.query(`SELECT * FROM public.entitlement_settle($1, $2)`, [accountId, hold]);
    await db.query(
      `INSERT INTO public.conversation_turns (id, conversation_id, account_id, idempotency_key, input_hmac, status, charged, user_text_redacted, canonical_text, assistant_text, parts_json, effects_json, entitlement_hold_id, cost_microusd, created_at, committed_at)
       VALUES ($1::uuid, $2, $3, $1::text, $4, $5, $6, 'SECRET user', 'SECRET canonical', 'SECRET assistant', '[{"t":"SECRET"}]', '{"x":"SECRET"}', $7, 12, now() - $8::interval, CASE WHEN $6 THEN now() - $8::interval END)`,
      [id, conversationId, accountId, randomBytes(32), status, done, hold, age],
    );
    const usageId = await one(
      `INSERT INTO public.llm_usage_events (idempotency_key, budget_date, turn_id, model_route, status, reserved_microusd, actual_microusd, expires_at, settled_at)
       VALUES ($1, current_date - 400, $2, 'lc2', $3, 20, $4, now(), $5) RETURNING id`,
      [`e5:${id}`, id, done ? "settled" : "reserved", done ? 12 : null, done ? new Date() : null],
    );
    return { id, accountId, conversationId, hold, usageId };
  }

  // -------------------------------------------------------------------------
  // Running and reading
  // -------------------------------------------------------------------------
  const setMode = (modes: Partial<Record<Class, string>> | string) =>
    owner.query(`UPDATE public.app_config SET value = $1 WHERE key = 'retention_mode'`, [
      JSON.stringify(typeof modes === "string" ? Object.fromEntries(CLASSES.map((c) => [c, modes])) : modes),
    ]);
  const cronRequest = (secret = CRON_SECRET) =>
    new Request("http://127.0.0.1/api/cron/retention", { method: "POST", headers: { authorization: `Bearer ${secret}` } });
  type Completed = Extract<RetentionSweepResult, { status: "completed" }>;
  async function sweep(options: Parameters<typeof handleRetentionCronPost>[1] = {}): Promise<Completed> {
    const res = await handleRetentionCronPost(cronRequest(), { storage, ...options });
    expect(res.status).toBe(200);
    const body = (await res.json()) as Completed;
    for (const [c, report] of Object.entries(body.classes ?? {})) expect(report.error, c).toBeUndefined();
    return body;
  }
  const overdue = async () =>
    Object.fromEntries((await ops.query(`SELECT class, overdue::int, held::int FROM public.retention_overdue_v`)).rows.map((r) => [r.class, [r.overdue, r.held]]));
  const count = (table: string, where = "true", params: unknown[] = []) => one<number>(`SELECT count(*)::int FROM public.${table} WHERE ${where}`, params);
  const row = async (table: string, id: string) => (await db.query(`SELECT * FROM public.${table} WHERE id = $1`, [id])).rows[0];
  const task = async (subjectId: string) =>
    (await db.query(`SELECT * FROM public.retention_tasks WHERE subject_id = $1 ORDER BY generation DESC LIMIT 1`, [subjectId])).rows[0];
  const versions = (prefix: string) => storage.listObjectVersions({ bucket: PRIVATE, prefix });
  const uploads = async (prefix: string) => storage.openUploads(PRIVATE, prefix);
  const expectPurged = async (d: Draft) => {
    expect(await versions(d.prefix)).toEqual([]);
    expect(await uploads(d.prefix)).toEqual([]);
  };
  /** Content hash of every table, so "changed nothing" covers columns nobody thought of. */
  async function snapshot(except: string[] = []): Promise<Record<string, string>> {
    const tables = await db.query<{ t: string }>(`SELECT tablename AS t FROM pg_tables WHERE schemaname = 'public' ORDER BY 1`);
    const out: Record<string, string> = {};
    for (const { t } of tables.rows) {
      if (!except.includes(t)) out[t] = await one(`SELECT count(*) || ':' || COALESCE(md5(string_agg(x::text, '|' ORDER BY x::text)), '') FROM public.${t} x`);
    }
    return out;
  }
  const ACCOUNTING = ["entitlement_ledger", "entitlement_balances", "entitlement_holds", "llm_usage_events", "llm_budget_daily", "conversations", "tour_job_events", "referrals"];
  async function accounting(): Promise<Record<string, string>> {
    const all = await snapshot();
    return Object.fromEntries(Object.entries(all).filter(([t]) => ACCOUNTING.includes(t)));
  }

  // -------------------------------------------------------------------------
  // Gate 1: migration and privileges
  // -------------------------------------------------------------------------
  it("installs cleanly, is idempotent, and starts every class in dry_run", async () => {
    const files = loadMigrationFiles(MIGRATIONS);
    expect(files.map((f) => f.version)).toContain(E5);
    expect(await runMigrations({ databaseUrl: url("mirasa_migrate"), dir: MIGRATIONS, logger: silent })).toEqual({
      newlyApplied: 0, skipped: files.length, total: files.length,
    });
    expect(await one(`SELECT value FROM public.app_config WHERE key = 'retention_mode'`)).toEqual(Object.fromEntries(CLASSES.map((c) => [c, "dry_run"])));
  });

  it("upgrades a live 001..012 database and backfills lead deadlines from creation, clamping month ends", async () => {
    const base = path.join(rootDir, "m012");
    const next = path.join(rootDir, "m021");
    mkdirSync(base);
    mkdirSync(next);
    // Only 001..012 and 021: this proves the slice does not need 013..020.
    for (const f of loadMigrationFiles(MIGRATIONS)) {
      if (f.version <= BASELINE) copyFileSync(f.fullPath, path.join(base, f.version));
      if (f.version <= BASELINE || f.version === E5) copyFileSync(f.fullPath, path.join(next, f.version));
    }
    const migrate = (dir: string) => runMigrations({ databaseUrl: url("mirasa_migrate", "mirasa_upgrade"), dir, logger: silent });
    expect(await migrate(base)).toMatchObject({ newlyApplied: 12 });
    const old = pool("mirasa_super", "mirasa_upgrade", 2);
    const lid = await listing(await account(old), old);
    const cases: [string, string][] = [
      ["2024-02-29T03:00:00Z", "2025-02-28T03:00:00.000Z"],
      ["2024-02-28T18:30:00Z", "2025-02-27T18:30:00.000Z"], // already 29 Feb in Vietnam
      ["2025-08-31T16:59:59Z", "2026-08-31T16:59:59.000Z"],
    ];
    const ids: string[] = [];
    for (const [created] of cases) ids.push(await lead(created, old, lid));
    expect(await migrate(next)).toMatchObject({ newlyApplied: 1 });
    expect(await migrate(next)).toMatchObject({ newlyApplied: 0 });
    for (const [i, [, due]] of cases.entries()) {
      expect((await one<Date>(`SELECT retain_until FROM public.leads WHERE id = $1`, [ids[i]], old)).toISOString()).toBe(due);
    }
    const fresh = await lead("2028-02-29T03:00:00Z", old, lid);
    expect((await one<Date>(`SELECT retain_until FROM public.leads WHERE id = $1`, [fresh], old)).toISOString()).toBe("2029-02-28T03:00:00.000Z");
  }, 60_000);

  it("gives mirasa_app and mirasa_auth nothing, and mirasa_ops reads plus entry points only", async () => {
    const rels = (await db.query<{ n: string }>(`SELECT relname AS n FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r','v') AND relname LIKE 'retention\\_%'`)).rows.map((r) => r.n);
    expect(rels.sort()).toEqual(["retention_due_v", "retention_holds", "retention_overdue_v", "retention_runs", "retention_tasks"]);
    const fns = (
      await db.query<{ name: string; call: string; definer: boolean; config: string[]; ops: boolean }>(
        `SELECT proname AS name, prosecdef AS definer, proconfig AS config, has_function_privilege('mirasa_ops', oid, 'EXECUTE') AS ops,
                'SELECT public.' || proname || '(' || COALESCE((SELECT string_agg('NULL::' || format_type(t, NULL), ', ' ORDER BY o) FROM unnest(proargtypes) WITH ORDINALITY a(t, o)), '') || ')' AS call
           FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname LIKE 'retention\\_%'
            AND prorettype <> 'trigger'::regtype`,
      )
    ).rows;
    const entry = ["retention_commit", "retention_dry_run_summary", "retention_hold_place", "retention_hold_release", "retention_objects_done", "retention_plan", "retention_release", "retention_run_finish", "retention_run_start"];
    expect(fns.filter((f) => f.ops).map((f) => f.name).sort()).toEqual(entry);
    for (const fn of fns) {
      expect(fn.config, fn.name).toEqual(["search_path=pg_catalog, public, pg_temp"]);
      expect(fn.definer, fn.name).toBe(fn.ops);
    }
    const auth = pool("mirasa_auth", "mirasa", 1);
    for (const role of [app, auth]) {
      for (const rel of rels) await expect(role.query(`SELECT 1 FROM public.${rel}`), rel).rejects.toMatchObject(DENIED);
      for (const fn of fns) await expect(role.query(fn.call), fn.call).rejects.toMatchObject(DENIED);
      await expect(role.query(`INSERT INTO public.retention_holds (subject_table, subject_id, reason, created_by) VALUES ('leads', gen_random_uuid(), 'x', 'x')`)).rejects.toMatchObject(DENIED);
    }
    for (const sql of [
      `UPDATE public.retention_tasks SET state = 'done'`,
      `DELETE FROM public.retention_runs`,
      `INSERT INTO public.retention_holds (subject_table, subject_id, reason, created_by) VALUES ('leads', gen_random_uuid(), 'x', 'x')`,
      `SELECT * FROM public.retention_due_v`,
      `UPDATE public.app_config SET value = '{}' WHERE key = 'retention_mode'`,
      `DELETE FROM public.leads`,
    ]) {
      await expect(ops.query(sql), sql).rejects.toMatchObject(DENIED);
    }
    expect(await count("retention_tasks")).toBe(0);
  });

  // -------------------------------------------------------------------------
  // Gate 2: dry run. Gate 3: enforce, on the same seeded rows
  // -------------------------------------------------------------------------
  type Seed = Awaited<ReturnType<typeof seedOverdue>>;
  let seed: Seed;
  let before: Record<string, string>;

  async function seedOverdue() {
    const r3 = await draft("31 days");
    return {
      r1: await job("published", "91 days"),
      r1Young: await job("published", "89 days"),
      r2: await job("rejected", "15 days"),
      r2Young: await job("rejected", "13 days"),
      r3,
      r3Turn: await turn("31 days", "committed", { draftId: r3.id }),
      r3Young: await draft("29 days"),
      r4: await lead(await ago("13 months")),
      r4Young: await lead(await ago("11 months")),
      // The question is due and takes its young asker along.
      r5: await question("13 months", ["13 months", "1 month"]),
      // Only the first asker is due; the question stays.
      r5Partial: await question("11 months", ["13 months", "1 month"]),
      r6: await turn("13 months"),
      r6Open: await turn("13 months", "admitted"),
      r6Young: await turn("11 months"),
      r7Hash: "",
    };
  }

  it("dry run counts every class, writes one run row, and changes nothing else", async () => {
    seed = await seedOverdue();
    seed.r7Hash = await token(seed.r5Partial.id, "31 days");
    // E1 physical answers point out to a durable fact. E3 request receipts point in.
    const fact = await one(`INSERT INTO public.property_facts (property_id, field_key, state, value, provenance)
      SELECT property_id, 'living_area', 'confirmed', '64', 'owner_qa_reply' FROM public.listings WHERE id = $1 RETURNING id`, [listingId]);
    await db.query("UPDATE public.listing_questions SET field_key = 'living_area', answer_property_fact_id = $2 WHERE id = $1", [seed.r5.id, fact]);
    await db.query(`INSERT INTO public.question_answer_requests (account_id, idempotency_key, question_id, payload_sha256, result)
      VALUES ($1, 'retention-test', $2, $3, '{}')`, [ownerId, seed.r5.id, randomBytes(32)]);
    const objects = [await versions(""), await uploads("")];
    const rows = await snapshot(["retention_runs"]);
    await expect(getDraftDetail({ draftId: seed.r3.id, accountId: seed.r3.accountId })).rejects.toMatchObject({ status: 410 });
    for (const closed of [seed.r1, seed.r2]) {
      const detail = await getDraftDetail({ draftId: closed.id, accountId: closed.accountId });
      expect(detail.assets).toEqual([]);
      if (closed === seed.r2) expect(JSON.stringify(detail)).not.toContain("SECRET");
    }

    const result = await sweep();
    expect(result).toMatchObject({ ok: true, status: "completed", mode: "dry_run", moreWork: false });
    const expected = { R1: 1, R2: 1, R3: 1, R4: 1, R5: 2, R6: 2, R7: 1 };
    expect(Object.fromEntries(CLASSES.map((c) => [c, result.classes[c]!.candidates]))).toEqual(expected);
    const run = (await db.query(`SELECT * FROM public.retention_runs`)).rows;
    expect(run).toHaveLength(1);
    expect(run[0]).toMatchObject({ id: result.runId, mode: "dry_run", error: null, finished_at: expect.any(Date) });
    expect(run[0].counts.R5).toMatchObject({ mode: "dry_run", candidates: 2, held: 0 });

    expect(await snapshot(["retention_runs"])).toEqual(rows);
    expect([await versions(""), await uploads("")]).toEqual(objects);

    // 'off', a typo and a missing key delete nothing either.
    await setMode({ R1: "off", R2: "Enforce", R3: "true" });
    const other = await sweep();
    expect(other.mode).toBe("mixed");
    expect(other.classes.R1!.mode).toBe("off");
    expect(other.classes.R2!.mode).toBe("dry_run");
    expect(await snapshot(["retention_runs", "app_config"])).toEqual(Object.fromEntries(Object.entries(rows).filter(([t]) => t !== "app_config")));
    expect([await versions(""), await uploads("")]).toEqual(objects);
  }, 60_000);

  it("the cron needs its secret, and only one sweep runs at a time", async () => {
    expect((await cronRoute(cronRequest("wrong"))).status).toBe(401);
    const holder = await ops.connect();
    try {
      await holder.query(`SELECT pg_advisory_lock(7020261222020)`);
      expect(await sweep()).toEqual({ ok: true, status: "already_running" });
    } finally {
      await holder.query(`SELECT pg_advisory_unlock(7020261222020)`);
      holder.release();
    }
    expect((await sweep()).status).toBe("completed"); // the skipped call left nothing locked
  });

  it("rejects direct changes to terminal turns and to the marker, for every role", async () => {
    const wipe = `user_text_redacted = NULL, canonical_text = NULL, assistant_text = NULL, parts_json = NULL, effects_json = NULL, failure_reason = NULL, anonymized_at = now()`;
    for (const role of [app, owner, db]) {
      await expect(role.query(`UPDATE public.conversation_turns SET assistant_text = 'x' WHERE id = $1`, [seed.r6.id])).rejects.toMatchObject(TERMINAL);
      await expect(role.query(`UPDATE public.conversation_turns SET ${wipe} WHERE id = $1`, [seed.r6.id])).rejects.toMatchObject(TERMINAL);
      await expect(role.query(`UPDATE public.conversation_turns SET anonymized_at = now() WHERE id = $1`, [seed.r6Open.id])).rejects.toMatchObject(TERMINAL);
    }
    await expect(
      app.query(
        `INSERT INTO public.conversation_turns (conversation_id, account_id, idempotency_key, input_hmac, status, committed_at, anonymized_at)
         VALUES ($1, $2, 'e5-forged', $3, 'committed', now(), now())`,
        [seed.r6.conversationId, seed.r6.accountId, randomBytes(32)],
      ),
    ).rejects.toMatchObject(TERMINAL);
    // The tombstone columns are closed to the app as well, even on rows it may otherwise edit.
    await expect(app.query(`UPDATE public.listing_drafts SET status = 'abandoned', retention_fenced_at = now() WHERE id = $1`, [seed.r3Young.id])).rejects.toMatchObject({ code: "MR021" });
    await expect(app.query(`UPDATE public.media_assets SET status = 'deleted', original_filename = NULL, upload_id = NULL, sha256 = NULL, deleted_at = now() WHERE draft_id = $1`, [seed.r3Young.id])).rejects.toMatchObject({ code: "MR021" });
  });

  it("enforce clears every overdue class and leaves accounting, held-back and public data alone", async () => {
    before = await accounting();
    const draftTurnBefore = await row("conversation_turns", seed.r6.id);
    const publicBefore = [storage.listKeys(PUBLIC), storage.listKeys(PRIVATE, "private/bundles/")];
    await setMode("enforce");
    const result = await sweep();
    expect(result).toMatchObject({ mode: "enforce", moreWork: false });
    for (const c of CLASSES) expect(result.classes[c]!.results?.failed, c).toBeUndefined();

    // Everything unheld is gone except the turn whose credit is still reserved.
    expect(await overdue()).toEqual({ R1: [0, 0], R2: [0, 0], R3: [0, 0], R4: [0, 0], R5: [0, 0], R6: [1, 0], R7: [0, 0] });
    for (const d of [seed.r1, seed.r2, seed.r3]) await expectPurged(d);
    for (const d of [seed.r1Young, seed.r2Young, seed.r3Young]) {
      expect((await versions(d.prefix)).length).toBe(5); // four writes and a delete marker
      expect(await uploads(d.prefix)).toHaveLength(1);
      expect((await row("listing_drafts", d.id)).retention_fenced_at).toBeNull();
    }
    expect([storage.listKeys(PUBLIC), storage.listKeys(PRIVATE, "private/bundles/")]).toEqual(publicBefore);

    // R1: media tombstoned, job and bundle intact.
    for (const d of [seed.r1, seed.r2, seed.r3]) {
      const assets = (await db.query(`SELECT status, deleted_at, original_filename, upload_id, sha256 FROM public.media_assets WHERE draft_id = $1`, [d.id])).rows;
      expect(assets).toHaveLength(2);
      for (const a of assets) expect(a).toEqual({ status: "deleted", deleted_at: expect.any(Date), original_filename: null, upload_id: null, sha256: null });
    }
    expect(await row("tour_jobs", seed.r1.jobId)).toMatchObject({ status: "published", scrubbed_at: null, frozen_bundle_json: { site: { address: "SECRET-STREET 12" } } });

    // R2: bundle replaced by a tombstone, row, digest, events and credit kept.
    const rejected = await row("tour_jobs", seed.r2.jobId);
    expect(rejected).toMatchObject({ status: "rejected", frozen_bundle_sha256: DIGEST, scrubbed_at: expect.any(Date) });
    expect(rejected.frozen_bundle_json).toEqual({ schema: "mirasa.intake-tombstone/1", job_id: seed.r2.jobId, draft_id: seed.r2.id, reason: "retention", scrubbed_at: expect.any(String) });
    expect(await count("tour_job_events", "job_id = $1", [seed.r2.jobId])).toBe(2);
    expect(await row("listing_drafts", seed.r2.id)).toMatchObject({ status: "submitted", payload_json: {}, total_bytes: "0" });
    expect((await row("tour_jobs", seed.r2Young.jobId)).scrubbed_at).toBeNull();

    // R3: abandoned skeleton, chat of that draft redacted.
    expect(await row("listing_drafts", seed.r3.id)).toMatchObject({ status: "abandoned", payload_json: {}, total_bytes: "0", retention_purged_at: expect.any(Date) });
    expect(await row("conversation_turns", seed.r3Turn.id)).toMatchObject({ assistant_text: null, anonymized_at: expect.any(Date) });

    // R4: lead gone, its notice emptied and unsendable.
    expect(await count("leads", "id = $1", [seed.r4])).toBe(0);
    expect(await count("leads", "id = $1", [seed.r4Young])).toBe(1);
    expect(await count("notification_outbox", "payload ->> 'lead_id' = $1 OR dedupe_key LIKE '%' || $1 || '%'", [seed.r4])).toBe(0);
    expect(await count("notification_outbox", "payload ->> 'lead_id' = $1 AND status = 'pending'", [seed.r4Young])).toBe(1);

    // R5: due question with all its askers; elsewhere only the due asker.
    expect(await count("listing_questions", "id = $1", [seed.r5.id])).toBe(0);
    expect(await count("question_answer_requests", "question_id = $1", [seed.r5.id])).toBe(0);
    expect(await count("property_facts", "field_key = 'living_area'")).toBe(1);
    expect(await count("question_askers", "question_id = $1", [seed.r5.id])).toBe(0);
    expect(await count("question_reply_tokens", "question_id = $1", [seed.r5.id])).toBe(0);
    expect(await row("listing_faq", seed.r5.faqId)).toMatchObject({ source_question_id: null, status: "published", answer_vi: "Public A" });
    expect(await row("listing_questions", seed.r5Partial.id)).toMatchObject({ question_text: "SECRET question" });
    expect((await db.query(`SELECT asker_key FROM public.question_askers WHERE question_id = $1`, [seed.r5Partial.id])).rows).toEqual([{ asker_key: seed.r5Partial.askerKeys[1] }]);
    const scrubbed = (await db.query(`SELECT * FROM public.notification_outbox WHERE dedupe_key LIKE 'retention:%'`)).rows;
    expect(scrubbed.length).toBeGreaterThanOrEqual(5);
    for (const n of scrubbed) {
      expect(n).toMatchObject({ status: "dead", payload: {}, recipient_address: null, recipient_account_id: null, claim_id: null, last_error: null });
      expect(n.dedupe_key).toMatch(/^retention:[0-9a-f]{64}$/);
    }
    expect(await count("notification_outbox", "payload ->> 'asker_key' = $1 AND recipient_address IS NOT NULL", [seed.r5Partial.askerKeys[1]])).toBe(1);

    // R6: only the six content columns and the marker changed.
    const content = { user_text_redacted: null, canonical_text: null, assistant_text: null, parts_json: null, effects_json: null, failure_reason: null };
    expect(await row("conversation_turns", seed.r6.id)).toEqual({ ...draftTurnBefore, ...content, anonymized_at: expect.any(Date) });
    expect(await row("conversation_turns", seed.r6Young.id)).toMatchObject({ assistant_text: "SECRET assistant", anonymized_at: null });
    expect(await row("conversation_turns", seed.r6Open.id)).toMatchObject({ status: "admitted", assistant_text: "SECRET assistant" });

    // R7: expired token gone, valid one kept.
    expect(await count("question_reply_tokens", "token_hash = $1", [seed.r7Hash])).toBe(0);
    expect(await count("question_reply_tokens", "token_hash = $1", [seed.r5Partial.tokenHash])).toBe(1);

    expect(await accounting()).toEqual(before);
    expect((await db.query(`SELECT * FROM public.entitlement_drift`)).rows).toEqual([]);

    // One content-free audit row per finished task.
    const audits = (await db.query(`SELECT a.*, t.class FROM public.audit_events a JOIN public.retention_tasks t ON a.request_id = 'retention:' || t.id`)).rows;
    expect(audits).toHaveLength(await count("retention_tasks", "state = 'done'"));
    expect(audits).toHaveLength(8);
    expect(JSON.stringify(audits)).not.toMatch(/SECRET|secret@|private\/|\+849/);
    expect(await one(`SELECT string_agg(t::text, '') FROM public.retention_tasks t`)).not.toMatch(/SECRET|secret@|v:/);
  }, 60_000);

  it("redacts a turn that died mid-flight once its credit and budget were recovered", async () => {
    const held = await sweep();
    expect(held.classes.R6!.results).toEqual({});
    await db.query(`SELECT * FROM public.entitlement_release($1, $2, 'expired')`, [seed.r6Open.accountId, seed.r6Open.hold]);
    await db.query(`UPDATE public.llm_usage_events SET status = 'expired', settled_at = now() WHERE id = $1`, [seed.r6Open.usageId]);
    const recovered = await accounting();
    await sweep();
    expect(await row("conversation_turns", seed.r6Open.id)).toMatchObject({ status: "failed", assistant_text: null, failure_reason: null, anonymized_at: expect.any(Date) });
    expect(await overdue()).toMatchObject({ R6: [0, 0] });
    expect(await accounting()).toEqual(recovered);
    expect((await db.query(`SELECT * FROM public.entitlement_drift`)).rows).toEqual([]);
  });

  it("a redacted turn cannot be written again, by anyone", async () => {
    for (const role of [app, owner]) {
      await expect(role.query(`UPDATE public.conversation_turns SET assistant_text = 'back', anonymized_at = NULL WHERE id = $1`, [seed.r6.id])).rejects.toMatchObject(TERMINAL);
    }
  });

  // -------------------------------------------------------------------------
  // Failure, crash, holds and races
  // -------------------------------------------------------------------------
  it("a per-key delete error fails the task without touching rows, alerts after three attempts, then recovers", async () => {
    const d = await draft("40 days");
    storage.deleteErrors.set(d.keys[0]!, "AccessDenied");
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      const result = await sweep();
      expect(result.classes.R3!.results).toEqual({ failed: 1 });
      expect(await task(d.id)).toMatchObject({ state: "failed", attempts: attempt, last_error: "storage:delete_failed:accessdenied", claim_id: null });
    }
    expect(await row("listing_drafts", d.id)).toMatchObject({ status: "abandoned", retention_fenced_at: expect.any(Date), retention_purged_at: null });
    expect(await count("media_assets", "draft_id = $1 AND deleted_at IS NULL", [d.id])).toBe(2);
    expect(await overdue()).toMatchObject({ R3: [1, 0] });

    const lookupToken = async () => ({ id: randomUUID(), name: "e5", capabilities: ["ops.health.read"] });
    const opsRequest = () => new Request("http://ops/api/ops/x", { headers: { [OPS_INGRESS_HEADER]: INGRESS, authorization: "Bearer t" } });
    const health = await handleOpsHealthGet(opsRequest(), { lookupToken });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, alerts: ["retention_tasks_failing"], retention: { available: true, failing_tasks: 1, overdue: { R3: 1, R4: 0 } } });
    const status = await (await handleOpsRetentionRunsGet(opsRequest(), { lookupToken })).json();
    expect(status.failed_tasks).toMatchObject([{ class: "R3", subject_id: d.id, attempts: 3, last_error: "storage:delete_failed:accessdenied" }]);
    expect(status.runs[0]).toMatchObject({ mode: "enforce", counts: { R3: { results: { failed: 1 } } } });
    expect(status.overdue).toHaveLength(7);

    storage.deleteErrors.clear();
    await sweep();
    expect(await task(d.id)).toMatchObject({ state: "done", attempts: 4, last_error: null });
    await expectPurged(d);
    expect(await (await handleOpsHealthGet(opsRequest(), { lookupToken })).json()).toMatchObject({ alerts: [] });
  });

  it("the ops endpoint is invisible without the ingress header and needs a capability", async () => {
    expect((await runsRoute(new Request("http://x/api/ops/retention/runs"))).status).toBe(404);
    const res = await handleOpsRetentionRunsGet(new Request("http://x", { headers: { [OPS_INGRESS_HEADER]: INGRESS, authorization: "Bearer t" } }), {
      lookupToken: async () => ({ id: "1", name: "e5", capabilities: ["ops.jobs.read"] }),
    });
    expect(res.status).toBe(403);
  });

  /** A sweep that dies: the claim is taken and never released. */
  async function claimAndCrash(cls: Class): Promise<{ task_id: string; claim_id: string; object_prefix: string }> {
    const run = await one(`SELECT run_id FROM public.retention_run_start()`, [], ops);
    const res = await ops.query(`SELECT * FROM public.retention_plan($1, $2, 10)`, [run, cls]);
    expect(res.rows).toHaveLength(1);
    return res.rows[0];
  }
  const purge = (d: Draft) =>
    purgeDraftObjects({ storage, bucket: PRIVATE, prefix: d.prefix, assetKeys: d.keys, signal: AbortSignal.timeout(5000) });

  it.each(["before objects_done", "after objects_done"])("recovers on a later tick from a crash between object deletion and commit (%s)", async (when) => {
    const d = await job("rejected", "20 days");
    const claim = await claimAndCrash("R2");
    expect(claim.object_prefix).toBe(d.prefix);
    expect(await one(`SELECT public.retention_commit($1, $2)`, [claim.task_id, claim.claim_id], ops)).toBe("not_ready");
    await purge(d);
    if (when === "after objects_done") await ops.query(`SELECT public.retention_objects_done($1, $2, 5, 1)`, [claim.task_id, claim.claim_id]);

    // The lease still protects the claim, the fence stays, the rows are untouched.
    expect((await sweep()).classes.R2!.results).toEqual({});
    expect(await row("listing_drafts", d.id)).toMatchObject({ retention_fenced_at: expect.any(Date), retention_purged_at: null });

    await db.query(`UPDATE public.retention_tasks SET lease_until = now() - interval '1 second' WHERE id = $1`, [claim.task_id]);
    expect((await sweep()).classes.R2!.results).toEqual({ done: 1 });
    expect(await task(d.jobId)).toMatchObject({ id: claim.task_id, state: "done", generation: 1, attempts: 2 });
    expect((await row("tour_jobs", d.jobId)).frozen_bundle_json.schema).toBe("mirasa.intake-tombstone/1");
    expect(await count("audit_events", "request_id = $1", [`retention:${claim.task_id}`])).toBe(1);
    // The dead worker's claim is worthless if it comes back.
    expect(await one(`SELECT public.retention_commit($1, $2)`, [claim.task_id, claim.claim_id], ops)).toBe("stale_claim");
    expect(await count("retention_runs", "error = 'interrupted' AND finished_at IS NOT NULL")).toBeGreaterThan(0);
  });

  const hold = (table: string, id: string) =>
    one<string>(`SELECT outcome FROM public.retention_hold_place($1, $2, 'dispute 42', NULL, 'operator')`, [table, id], ops);
  const releaseHolds = () => ops.query(`SELECT public.retention_hold_release(id, 'operator') FROM public.retention_holds WHERE released_at IS NULL`);

  it("active holds stop every class, on the subject or its parent, and releasing them resumes it", async () => {
    const r1 = await job("published", "100 days");
    const r2 = await job("rejected", "20 days");
    const r3 = await draft("40 days");
    const r4 = await lead(await ago("14 months"));
    const r5 = await question("14 months", ["14 months"]);
    const r5b = await question("11 months", ["14 months"]);
    const r6 = await turn("14 months");
    const r7 = await token(r5b.id, "40 days");
    const r7Key = await one(`SELECT retention_key FROM public.question_reply_tokens WHERE token_hash = $1`, [r7]);
    const asker = await one(`SELECT retention_key FROM public.question_askers WHERE question_id = $1`, [r5b.id]);
    for (const [table, id] of [["listing_drafts", r1.id], ["tour_jobs", r2.jobId], ["listing_drafts", r3.id], ["leads", r4], ["listing_questions", r5.id], ["question_askers", asker], ["conversations", r6.conversationId], ["question_reply_tokens", r7Key]] as const) {
      expect(await hold(table, id), table).toBe("placed");
    }
    await expect(hold("leads", randomUUID())).rejects.toMatchObject({ code: "22023" });
    const rows = await snapshot(["retention_runs", "retention_tasks"]);
    const objects = [await versions(""), await uploads("")];
    const result = await sweep();
    for (const c of CLASSES) expect(result.classes[c]!.results, c).toEqual({});
    expect(await overdue()).toEqual({ R1: [0, 1], R2: [0, 1], R3: [0, 1], R4: [0, 1], R5: [0, 2], R6: [0, 1], R7: [0, 1] });
    expect(await snapshot(["retention_runs", "retention_tasks"])).toEqual(rows);
    expect([await versions(""), await uploads("")]).toEqual(objects);
    expect(await count("retention_tasks", "state = 'held'")).toBe(8);

    await releaseHolds();
    await sweep();
    expect(await overdue()).toEqual(Object.fromEntries(CLASSES.map((c) => [c, [0, 0]])));
    expect(await count("retention_tasks", "state NOT IN ('done', 'cancelled')")).toBe(0);
    for (const d of [r1, r2, r3]) await expectPurged(d);
    // Too late for a hold: the caller is told so instead of being reassured.
    expect(await hold("tour_jobs", r2.jobId)).toBe("already_started");
    expect(await hold("conversations", r6.conversationId)).toBe("already_started");
    expect(await hold("leads", r4)).toBe("already_started");
    await releaseHolds();
  }, 60_000);

  it("honors intake chat holds during draft cleanup and masks expired replay before cleanup", async () => {
    const idle = await draft("40 days");
    const chat = await turn("32 days", "committed", { draftId: idle.id });
    await hold("conversation_turns", chat.id);
    const readHolds = async (capability: string) => (await handleOpsRetentionRunsGet(
      new Request("http://x", { headers: { [OPS_INGRESS_HEADER]: INGRESS, authorization: "Bearer t" } }),
      { lookupToken: async () => ({ id: "1", name: "e5", capabilities: [capability] }) },
    )).json();
    expect((await readHolds("ops.health.read")).active_holds[0]).toMatchObject({ reason: null, created_by: null });
    expect((await readHolds("ops.retention.read")).active_holds[0]).toMatchObject({ reason: "dispute 42" });
    await sweep();
    expect(await task(idle.id)).toMatchObject({ state: "held" });
    expect(await row("conversation_turns", chat.id)).toMatchObject({ assistant_text: "SECRET assistant" });
    await releaseHolds();
    await sweep();
    expect(await row("conversation_turns", chat.id)).toMatchObject({ assistant_text: null });
    const old = await turn("13 months");
    for (const store of [createPgTurnStore(app), createPgIntakeTurnStore(app)]) {
      expect(await store.findTurnByIdempotencyKey(old.id)).toMatchObject({ expired: true, assistantText: null, effectsJson: null });
      expect(await store.getRecentVerifiedHistory(old.conversationId, 5)).toEqual([]);
    }
    await sweep();
    expect(await createPgTurnStore(app).findTurnByIdempotencyKey(old.id)).toMatchObject({ expired: true });
  });

  it("a hold placed after the claim still stops a database-only deletion", async () => {
    const id = await lead(await ago("14 months"));
    const claim = await claimAndCrash("R4");
    expect(await hold("leads", id)).toBe("placed");
    expect(await one(`SELECT public.retention_commit($1, $2)`, [claim.task_id, claim.claim_id], ops)).toBe("held");
    expect(await count("leads", "id = $1", [id])).toBe(1);
    await releaseHolds();
    await setMode({ R4: "off" });
    await sweep();
    expect(await count("leads", "id = $1", [id])).toBe(1);
    await setMode("enforce");
    await sweep();
    expect(await count("leads", "id = $1", [id])).toBe(0);
  });

  it("a fenced draft drains its upload, and refuses upload, submit, edit and reopen", async () => {
    const accountId = await account();
    const deps = { storage, privateBucket: PRIVATE, rateLimitExecutor: createInMemoryRateLimitExecutor(), rateLimitSecret: "e5-pepper-0123456789", diskGuard: { check: async () => ({ allowed: true }) } as never };
    const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), randomBytes(60)]);
    const open = await createMultipartUploadAsset({ accountId, filename: "a.jpg", sizeBytes: jpeg.length }, deps);
    const part = storage.uploadPartSync(open.uploadId, 1, jpeg);
    const session = { accountId, draftId: open.draftId, assetId: open.assetId, uploadId: open.uploadId };
    await db.query(`UPDATE public.media_assets SET created_at = now() - interval '40 days' WHERE draft_id = $1`, [open.draftId]);
    await db.query(`UPDATE public.listing_drafts SET updated_at = now() - interval '40 days' WHERE id = $1`, [open.draftId]);
    const prefix = `private/drafts/${open.draftId}/`;

    // First tick: fenced, but signed URLs may still be in use, so nothing is deleted yet.
    expect((await sweep()).classes.R3!.results).toEqual({});
    expect(await task(open.draftId)).toMatchObject({ state: "planned", attempts: 0, drain_until: expect.any(Date) });
    expect(await uploads(prefix)).toHaveLength(1);

    const closed = { status: 409, code: "draft_not_open" };
    await expect(signMultipartUploadPart({ ...session, partNumber: 1 }, deps)).rejects.toMatchObject(closed);
    await expect(completeMultipartUploadAsset({ ...session, parts: [{ partNumber: 1, etag: part.etag }] }, deps)).rejects.toMatchObject(closed);
    await expect(abortMultipartUploadAsset(session, deps)).rejects.toMatchObject(closed);
    await expect(createMultipartUploadAsset({ accountId, draftId: open.draftId, filename: "b.jpg", sizeBytes: 64 }, deps)).rejects.toMatchObject(closed);
    await expect(submitDraftAsJob({ accountId, draftId: open.draftId, rightsAttested: true })).rejects.toMatchObject(closed);
    await expect(getDraftDetail({ accountId, draftId: open.draftId })).rejects.toMatchObject({ status: 410, code: "draft_expired" });
    await expect(listDraftAssets({ accountId, draftId: open.draftId }, deps)).rejects.toMatchObject({ status: 410, code: "draft_expired" });
    // The database refuses too, for a request that passed the service checks before the fence.
    const fenced = { code: "MR021" };
    await expect(app.query(`UPDATE public.listing_drafts SET status = 'open' WHERE id = $1`, [open.draftId])).rejects.toMatchObject(fenced);
    await expect(app.query(`UPDATE public.media_assets SET status = 'uploaded' WHERE id = $1`, [open.assetId])).rejects.toMatchObject(fenced);
    await expect(ops.query(`UPDATE public.media_assets SET status = 'verified' WHERE id = $1`, [open.assetId])).rejects.toMatchObject(fenced);
    await expect(
      app.query(`INSERT INTO public.media_assets (draft_id, account_id, kind, s3_key, size_bytes) VALUES ($1, $2, 'photo', $3, 1)`, [open.draftId, accountId, `${prefix}${randomUUID()}.jpg`]),
    ).rejects.toMatchObject(fenced);
    expect((await app.query(`SELECT outcome FROM public.tour_job_submit($1, $2, 'e5-fenced', $3, $4, true)`, [accountId, open.draftId, JSON.stringify({ job_id: randomUUID() }), DIGEST])).rows[0].outcome).toBe("draft_not_open");
    // The person can start over at once.
    expect((await getOrCreateOpenDraft({ accountId })).draft.id).not.toBe(open.draftId);

    await db.query(`UPDATE public.retention_tasks SET drain_until = now() WHERE subject_id = $1`, [open.draftId]);
    expect((await sweep()).classes.R3!.results).toEqual({ done: 1 });
    expect(await uploads(prefix)).toEqual([]);
    expect(await task(open.draftId)).toMatchObject({ state: "done", uploads_aborted: 1 });
  }, 60_000);

  it("a fence landing in the middle of upload creation leaves no orphan upload", async () => {
    const accountId = await account();
    let created = "";
    const racing = Object.assign(Object.create(storage) as MemoryStorageDriver, {
      async createMultipartUpload(input: Parameters<MemoryStorageDriver["createMultipartUpload"]>[0]) {
        const upload = await storage.createMultipartUpload(input);
        created = upload.uploadId;
        const draftId = input.key.split("/")[2];
        await db.query(`UPDATE public.media_assets SET created_at = now() - interval '40 days' WHERE draft_id = $1`, [draftId]);
        await db.query(`UPDATE public.listing_drafts SET updated_at = now() - interval '40 days' WHERE id = $1`, [draftId]);
        await sweep();
        return upload;
      },
    });
    await expect(
      createMultipartUploadAsset(
        { accountId, filename: "a.jpg", sizeBytes: 64 },
        { storage: racing, privateBucket: PRIVATE, rateLimitExecutor: createInMemoryRateLimitExecutor(), rateLimitSecret: "e5-pepper-0123456789", diskGuard: { check: async () => ({ allowed: true }) } as never },
      ),
    ).rejects.toMatchObject({ status: 409 });
    expect(storage.hasActiveMultipartUpload(created)).toBe(false);
    await db.query(`UPDATE public.retention_tasks SET drain_until = now() WHERE drain_until > now()`);
    expect((await sweep()).classes.R3!.results).toEqual({ done: 1 });
  });

  it("replaying the submit of a scrubbed job reports it as expired", async () => {
    await expect(submitDraftAsJob({ accountId: seed.r2.accountId, draftId: seed.r2.id, rightsAttested: true })).rejects.toMatchObject({ status: 410, code: "submission_expired" });
  });

  it("recent chat or uploads keep a draft alive although the row itself is old", async () => {
    const chatting = await draft("40 days");
    await turn("2 days", "committed", { draftId: chatting.id });
    const uploading = await draft("40 days");
    await db.query(`UPDATE public.media_assets SET completed_at = now() - interval '1 day' WHERE s3_key = $1`, [uploading.keys[0]]);
    expect((await sweep()).classes.R3).toMatchObject({ candidates: 0 });
    expect(await count("listing_drafts", "id = ANY($1) AND status = 'open' AND retention_fenced_at IS NULL", [[chatting.id, uploading.id]])).toBe(2);
  });

  it("quarantines a draft whose object keys belong to another draft", async () => {
    const victim = await draft("1 day");
    const d = await draft("40 days");
    await db.query(`UPDATE public.media_assets SET s3_key = $2 WHERE s3_key = $1`, [d.keys[0], `${victim.prefix}${randomUUID()}.jpg`]);
    const objects = [await versions(d.prefix), await versions(victim.prefix)];
    await sweep();
    expect(await task(d.id)).toMatchObject({ state: "failed", last_error: "object_key_ownership" });
    expect([await versions(d.prefix), await versions(victim.prefix)]).toEqual(objects);
    expect(await row("listing_drafts", d.id)).toMatchObject({ status: "open", retention_fenced_at: null });
    await db.query(`UPDATE public.media_assets SET s3_key = $2 WHERE draft_id = $1 AND s3_key LIKE $3`, [d.id, d.keys[0], `${victim.prefix}%`]);
    await sweep();
    await expectPurged(d);
    expect((await versions(victim.prefix)).length).toBe(5);
  });

  it("looks at a purged prefix once more a day later and removes a late write", async () => {
    const late = `${seed.r3.prefix}${randomUUID()}.jpg`;
    await storage.putObject({ bucket: PRIVATE, key: late, body: "late", contentType: "image/jpeg" });
    await db.query(`UPDATE public.retention_tasks SET reconcile_after = now() WHERE subject_id = $1`, [seed.r3.id]);
    expect((await sweep()).classes.R3!.results).toEqual({ done: 1 });
    await expectPurged(seed.r3);
    expect(await task(seed.r3.id)).toMatchObject({ generation: 2, state: "done", objects_deleted: 1, reconcile_after: null });
    expect((await sweep()).classes.R3!.results).toEqual({});
  });

  it("stops at the task limit and the time budget without losing or failing work", async () => {
    const ids = [];
    for (let i = 0; i < 3; i += 1) ids.push(await lead(await ago("14 months")));
    const first = await sweep({ maxTasks: 2 });
    expect(first).toMatchObject({ moreWork: true });
    expect(first.classes.R4!.results).toEqual({ done: 2 });

    const d = await draft("40 days");
    const slow = Object.assign(Object.create(storage) as MemoryStorageDriver, {
      listObjectVersions: ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_, reject) => signal!.addEventListener("abort", () => reject(signal!.reason))),
    });
    const second = await runRetentionSweep({ pool: ops, storage: slow, privateBucket: PRIVATE, workBudgetMs: 300 });
    expect(second).toMatchObject({ status: "completed", moreWork: true, classes: { R3: { results: { yielded: 1 } } } });
    expect(await task(d.id)).toMatchObject({ state: "deleting", attempts: 0, claim_id: null, last_error: null });
    expect((await sweep()).moreWork).toBe(false);
    await expectPurged(d);
    expect(await count("leads", "id = ANY($1)", [ids])).toBe(0);
  });

  it("keeps the other classes going and alerts when one class breaks", async () => {
    const d = await draft("40 days");
    const id = await lead(await ago("14 months"));
    await db.query(`ALTER TABLE public.listing_drafts ADD CONSTRAINT e5_break CHECK (id <> '${d.id}' OR status = 'open') NOT VALID`);
    const lookupToken = async () => ({ id: "1", name: "e5", capabilities: ["ops.health.read"] });
    const health = async () =>
      (await handleOpsHealthGet(new Request("http://x", { headers: { [OPS_INGRESS_HEADER]: INGRESS, authorization: "Bearer t" } }), { lookupToken })).json();
    const result = await runRetentionSweep({ pool: ops, storage, privateBucket: PRIVATE });
    expect(result).toMatchObject({ classes: { R3: { error: "code:23514" }, R4: { results: { done: 1 } } } });
    expect(await count("leads", "id = $1", [id])).toBe(0);
    expect(await health()).toMatchObject({ alerts: ["retention_run_failed"], retention: { last_run_error: "class_error:R3" } });
    await db.query(`ALTER TABLE public.listing_drafts DROP CONSTRAINT e5_break`);
    await sweep();
    await expectPurged(d);
    expect(await health()).toMatchObject({ alerts: [] });
  });

  it("never deletes outside one draft's prefix, whatever it is asked", async () => {
    const all = storage.listKeys(PRIVATE);
    for (const prefix of ["", "public/", "private/", "private/drafts/", "private/drafts/abc/", `private/drafts/${randomUUID()}`, `private/drafts/${randomUUID()}/../`]) {
      await expect(purgeDraftObjects({ storage, bucket: PRIVATE, prefix, assetKeys: [], signal: AbortSignal.timeout(1000) }), prefix).rejects.toMatchObject({ code: "invalid_prefix" });
    }
    expect(storage.listKeys(PRIVATE)).toEqual(all);
    expect(storage.listKeys(PUBLIC)).toEqual(["public/listings/e5/photo.webp"]);
  });

  it("ends with nothing overdue, no drift, and the original ledger and budget rows unchanged", async () => {
    expect(await overdue()).toEqual(Object.fromEntries(CLASSES.map((c) => [c, [0, 0]])));
    expect((await db.query(`SELECT * FROM public.entitlement_drift`)).rows).toEqual([]);
    expect(await count("retention_tasks", "state NOT IN ('done', 'cancelled')")).toBe(0);
    expect(await count("retention_runs", "finished_at IS NULL")).toBe(0);
    expect((await db.query(`SELECT 1 FROM pg_locks WHERE locktype = 'advisory'`)).rows).toEqual([]);
  });
});
