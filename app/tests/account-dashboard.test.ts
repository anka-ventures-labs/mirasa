/**
 * Owner dashboard on `/account` ("My properties & leads", migration 012).
 *
 * 1. Handler: the owner reads use the verified session token only, a failure there
 *    degrades to `owner_dashboard: "unavailable"` instead of a 503.
 * 2. Wire parser and server render (status/intent labels, ?lang=en links,
 *    empty states, no contact fields).
 * 3. Real PostgreSQL 17 (all migrations, real role pools): accurate counts,
 *    ordering, the lead cap, strict cross-account isolation, and `mirasa_app`
 *    still has no raw SELECT on `public.listings`. Skipped without PG17 binaries
 *    locally and required when `CI` or `MIRASA_REQUIRE_PG17=1` is set.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handleAccountSummaryGet } from "@/app/api/account/summary/handler";
import type { AuthSession, AuthUser } from "@/app/api/account/_lib/session";
import { createPgAccountStore, RECENT_LEADS_LIMIT, type AccountStore } from "@/app/api/account/_lib/store";
import { OwnerDashboard, type OwnerDashboardCopy } from "@/components/account/OwnerDashboard";
import {
  parseAccountSummary,
  type AccountSummary,
  type OwnedListingWire,
  type RecentLeadWire,
} from "@/lib/listings/client-api";
import { getCopy } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { loadMigrationFiles, runMigrations } from "../scripts/migrate.mjs";

// The components use the automatic JSX runtime under Next; Vitest needs the global.
(globalThis as unknown as { React: typeof React }).React = React;

const ORIGIN = "https://mirasa.test";
const USER: AuthUser = { id: "ba_owner_a", email: "owner-a@example.com", emailVerified: true, name: "Owner A" };
const SESSION_TOKEN = "test-session-token";
const ACCOUNT_ID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

const LISTING: OwnedListingWire = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "zr3-1615",
  title: "Zurich 3 · 2PN view sông",
  status: "published",
  plan_status: "verified",
  unit_precision: "floor_band",
  property_type: "ResidentialLease",
  list_price: 15_000_000,
  list_price_currency: "VND",
  list_price_frequency: "Monthly",
  published_at: "2026-12-20T03:00:00.000Z",
  modification_timestamp: "2026-12-21T03:00:00.000Z",
  lead_count: 3,
  open_question_count: 2,
  short_id: "7k3m9qx2rt",
  lifecycle: "active",
  visibility: "public",
  expires_at: null,
  reachable: true,
  can_answer: true,
};

const LEAD: RecentLeadWire = {
  id: "22222222-2222-4222-8222-222222222222",
  listing_id: LISTING.id,
  listing_slug: LISTING.slug,
  listing_title: LISTING.title,
  name: "Lan Nguyễn",
  intent: "viewing",
  created_at: "2026-12-21T04:30:00.000Z",
};

function stubStore(overrides: Partial<AccountStore> = {}) {
  const calls = { owned: [] as string[], leads: [] as Array<[string, number | undefined]> };
  const store: AccountStore = {
    async findAccountByAuthUserId() {
      return { id: ACCOUNT_ID, status: "verified", grantStatus: "granted" };
    },
    async bootstrapPendingAccount() {
      throw new Error("not used");
    },
    async resolveVerifiedVia() {
      return "email_otp";
    },
    async findAtumSubject() {
      return null;
    },
    async completeSignup() {
      throw new Error("not used");
    },
    async recordSignupConsent() {},
    async getBalances() {
      return {
        tour_credit: { available: 1, reserved: 0, consumed: 0 },
        chat_message: { available: 10, reserved: 0, consumed: 0 },
      };
    },
    async getReferralSummary() {
      return { referralCode: null, inviteLink: null, referredCount: 0, rewardedCount: 0, inReviewCount: 0, tourCreditsEarned: 0 };
    },
    async listOwnedListings(sessionToken) {
      calls.owned.push(sessionToken);
      return [LISTING];
    },
    async listRecentLeads(sessionToken, limit) {
      calls.leads.push([sessionToken, limit]);
      return [LEAD];
    },
    ...overrides,
  };
  return { store, calls };
}

function getSummary(store: AccountStore, url = `${ORIGIN}/api/account/summary`, user: AuthUser | null = USER) {
  return handleAccountSummaryGet(new Request(url), {
    resolveSession: async () => user && { sessionToken: SESSION_TOKEN, userId: user.id, user },
    store,
    origin: ORIGIN,
  });
}

// ---------------------------------------------------------------------------
// 1. Handler
// ---------------------------------------------------------------------------

describe("GET /api/account/summary owner dashboard", () => {
  it("returns owned listings and recent leads for the session only", async () => {
    const { store, calls } = stubStore();
    const res = await getSummary(store, `${ORIGIN}/api/account/summary?account_id=bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.owner_dashboard).toBe("ready");
    expect(body.owned_listings).toEqual([LISTING]);
    expect(body.recent_leads).toEqual([LEAD]);
    expect(calls.owned).toEqual([SESSION_TOKEN]);
    expect(calls.leads).toEqual([[SESSION_TOKEN, RECENT_LEADS_LIMIT]]);
    expect(JSON.stringify(body)).not.toContain(SESSION_TOKEN);
    for (const forbidden of ["phone_e164", "email", "zalo", "message", "unit_number", "stack", "unparsed_address"]) {
      expect(JSON.stringify(body.recent_leads)).not.toContain(`"${forbidden}"`);
      expect(JSON.stringify(body.owned_listings)).not.toContain(`"${forbidden}"`);
    }
    const parsed = parseAccountSummary(body);
    expect(parsed.kind).toBe("signed_in");
    if (parsed.kind === "signed_in") {
      expect(parsed.summary.owned_listings).toEqual([LISTING]);
      expect(parsed.summary.recent_leads).toEqual([LEAD]);
    }
  });

  it("answers a new account with empty arrays", async () => {
    const { store } = stubStore({ listOwnedListings: async () => [], listRecentLeads: async () => [] });
    const body = await (await getSummary(store)).json();
    expect(body).toMatchObject({ completed: true, owner_dashboard: "ready", owned_listings: [], recent_leads: [] });
  });

  it("keeps balances when the owner reads fail (never 500/503 for the dashboard alone)", async () => {
    const { store } = stubStore({ listOwnedListings: async () => Promise.reject(new Error("function does not exist")) });
    const res = await getSummary(store);
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({
      completed: true,
      owner_dashboard: "unavailable",
      owned_listings: [],
      recent_leads: [],
      balances: { tour_credit: { available: 1 } },
    });
  });

  it("still answers signed-out visitors without touching the store", async () => {
    const untouchable = new Proxy({} as AccountStore, {
      get() {
        return () => {
          throw new Error("store must not be touched");
        };
      },
    });
    const res = await getSummary(untouchable, undefined, null);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false });
  });
});

// ---------------------------------------------------------------------------
// 2. Wire parser and render
// ---------------------------------------------------------------------------

function summaryBody(extra: Record<string, unknown>) {
  return {
    authenticated: true,
    completed: true,
    status: "verified",
    grant_status: "granted",
    balances: {
      tour_credit: { available: 1, reserved: 0, consumed: 0 },
      chat_message: { available: 10, reserved: 0, consumed: 0 },
    },
    chat: { available: 10, allowance: 10 },
    referral: { code: null, invite_path: null, invite_url: null, referred_count: 0, rewarded_count: 0, in_review_count: 0, tour_credits_earned: 0 },
    ...extra,
  };
}

describe("owner dashboard wire parser", () => {
  it("drops malformed rows and unknown enums instead of failing the session", () => {
    const parsed = parseAccountSummary(
      summaryBody({
        owner_dashboard: "ready",
        owned_listings: [LISTING, { ...LISTING, status: "deleted" }, { id: 1 }, null],
        recent_leads: [LEAD, { ...LEAD, intent: "spam" }, { ...LEAD, name: 42 }],
      }),
    );
    expect(parsed.kind).toBe("signed_in");
    if (parsed.kind !== "signed_in") return;
    expect(parsed.summary.owned_listings).toEqual([LISTING]);
    expect(parsed.summary.recent_leads).toEqual([LEAD, { ...LEAD, intent: null }]);
  });

  it("treats an older server without owner fields as an empty, ready dashboard", () => {
    const parsed = parseAccountSummary(summaryBody({}));
    expect(parsed.kind === "signed_in" && parsed.summary).toMatchObject({
      owner_dashboard: "ready",
      owned_listings: [],
      recent_leads: [],
    });
  });
});

function ownerCopy(locale: Locale): OwnerDashboardCopy {
  const c = getCopy(locale);
  return {
    dashboard: c.auth_account.dashboard,
    intents: {
      viewing: c.listing.lead_form.intent_viewing,
      question: c.listing.lead_form.intent_question,
      offer: c.listing.lead_form.intent_offer,
    },
    priceSuffixMonthly: c.listing.hero.price_suffix_monthly,
    createCta: c.listing.supply_cta.page_banner_cta,
    createBody: c.intake.review_card.credit_hold_note,
    listingCta: c.emails.asker_answer_notification.cta_label,
  };
}

function render(locale: Locale, summary: Pick<AccountSummary, "owner_dashboard" | "owned_listings" | "recent_leads">) {
  const suffix = locale === "en" ? "?lang=en" : "";
  return renderToStaticMarkup(
    createElement(OwnerDashboard, {
      summary,
      locale,
      createHref: `/create${suffix}`,
      listingHref: `/p/zr3-1615${suffix}`,
      copy: ownerCopy(locale),
    }),
  );
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

describe("OwnerDashboard render", () => {
  it.each(["vi", "en"] as const)("renders properties and leads with localized labels (%s)", (locale) => {
    const d = getCopy(locale).auth_account.dashboard;
    const lf = getCopy(locale).listing.lead_form;
    const draft: OwnedListingWire = { ...LISTING, id: randomUUID(), slug: "draft-unit", short_id: "9x2rt7k3mq", status: "draft", lifecycle: "draft", visibility: "private", reachable: false, list_price: null, lead_count: 0, open_question_count: 0 };
    const html = render(locale, { owner_dashboard: "ready", owned_listings: [LISTING, draft], recent_leads: [LEAD] });
    const q = locale === "en" ? "?lang=en" : "";
    expect(html).toContain(escapeHtml(d.properties_title));
    expect(html).toContain(escapeHtml(d.leads_title));
    expect(html).toContain(escapeHtml(d.status_published));
    expect(html).toContain(escapeHtml(d.status_draft));
    expect(html).toContain(escapeHtml(lf.intent_viewing));
    expect(html).toContain(`href="/p/zr3-1615${q}"`);
    expect(html).toContain(`href="/account/leads/${LEAD.id}${q}"`);
    // Every listing can be managed; the unanswered questions lead straight to theirs.
    for (const id of [LISTING.short_id, draft.short_id]) expect(html).toContain(`href="/account/listings/${id}${q}"`);
    expect(html).toContain(`href="/account/listings/${LISTING.short_id}${q}#questions"`);
    // Drafts get no public link.
    expect(html).not.toContain(`/p/draft-unit`);
    // Unanswered questions are highlighted only when > 0.
    expect(html.match(/ring-accent\/25/g)?.length).toBe(1);
    expect(html).toContain(escapeHtml(getCopy(locale).listing.hero.price_suffix_monthly));
  });

  it.each(["vi", "en"] as const)("shows clean empty states with a /create button (%s)", (locale) => {
    const d = getCopy(locale).auth_account.dashboard;
    const html = render(locale, { owner_dashboard: "ready", owned_listings: [], recent_leads: [] });
    expect(html).toContain('data-testid="account-properties-empty"');
    expect(html).toContain('data-testid="account-leads-empty"');
    expect(html).toContain(escapeHtml(d.properties_empty_cta));
    expect(html).toContain(`href="/create${locale === "en" ? "?lang=en" : ""}"`);
  });

  it("shows the unavailable note instead of a misleading empty state", () => {
    const html = render("vi", { owner_dashboard: "unavailable", owned_listings: [], recent_leads: [] });
    expect(html).toContain('data-testid="account-properties-unavailable"');
    expect(html).not.toContain('data-testid="account-properties-empty"');
  });
});

// ---------------------------------------------------------------------------
// 3. Real PostgreSQL 17
// ---------------------------------------------------------------------------

const PG_BINS = [
  process.env.PG17_BIN,
  process.env.PG_BIN,
  "/opt/homebrew/opt/postgresql@17/bin",
  "/usr/local/opt/postgresql@17/bin",
  "/usr/lib/postgresql/17/bin",
].filter((d): d is string => Boolean(d));

function pgBin(name: string): string | null {
  for (const dir of PG_BINS) {
    const candidate = path.join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

const PG_AVAILABLE = Boolean(pgBin("initdb") && pgBin("pg_ctl") && pgBin("psql"));
const PG_REQUIRED = Boolean(process.env.CI) || process.env.MIRASA_REQUIRE_PG17 === "1";
if (!PG_AVAILABLE && PG_REQUIRED) {
  throw new Error("PostgreSQL 17 binaries are required for the owner dashboard gate.");
}
if (!PG_AVAILABLE) {
  console.warn("[account-dashboard] PostgreSQL 17 not found; skipping the PG17 block.");
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") return reject(new Error("no port"));
      srv.close(() => resolve(addr.port));
    });
  });
}

describe.skipIf(!PG_AVAILABLE)("owner dashboard on real PG17 (all migrations)", () => {
  const migrationsDir = path.resolve(__dirname, "../database/migrations");
  let rootDir = "";
  let dataDir = "";
  let migrateUrl = "";
  const pools: Pool[] = [];
  let superPool: Pool;
  let appPool: Pool;
  let authPool: Pool;
  let opsPool: Pool;
  const owners = {
    a: { user: { id: "ba_dash_a", email: "dash-a@example.com", emailVerified: true, name: "A" } as AuthUser, accountId: "", token: "" },
    b: { user: { id: "ba_dash_b", email: "dash-b@example.com", emailVerified: true, name: "B" } as AuthUser, accountId: "", token: "" },
    c: { user: { id: "ba_dash_c", email: "dash-c@example.com", emailVerified: true, name: "C" } as AuthUser, accountId: "", token: "" },
  };
  const ids = { aLive: "", aDraft: "", bLive: "" };

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-dash-"));
    dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(sock, { recursive: true, mode: 0o700 });
    const port = await freePort();
    const pass = { migrate: randomBytes(10).toString("hex"), app: randomBytes(10).toString("hex"), auth: randomBytes(10).toString("hex"), ops: randomBytes(10).toString("hex") };

    execFileSync(pgBin("initdb")!, ["-D", dataDir, "--username", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust"], { stdio: "pipe" });
    writeFileSync(
      path.join(dataDir, "postgresql.auto.conf"),
      [`listen_addresses = '127.0.0.1'`, `port = ${port}`, `unix_socket_directories = '${sock}'`, "max_connections = 30", "fsync = off", "synchronous_commit = off", "full_page_writes = off"].join("\n") + "\n",
    );
    execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-l", path.join(rootDir, "pg.log"), "-w", "start"], { stdio: "pipe" });
    const psql = (db: string, sql: string) =>
      execFileSync(pgBin("psql")!, ["-h", sock, "-p", String(port), "-U", "mirasa_super", "-d", db, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
    psql(
      "postgres",
      `CREATE ROLE mirasa_owner NOLOGIN;
       CREATE ROLE mirasa_migrate LOGIN PASSWORD '${pass.migrate}' IN ROLE mirasa_owner;
       CREATE ROLE mirasa_app LOGIN PASSWORD '${pass.app}';
       CREATE ROLE mirasa_ops LOGIN PASSWORD '${pass.ops}';
       CREATE ROLE mirasa_auth LOGIN PASSWORD '${pass.auth}';`,
    );
    psql("postgres", "CREATE DATABASE mirasa OWNER mirasa_owner ENCODING 'UTF8';");
    psql("mirasa", "CREATE EXTENSION IF NOT EXISTS pgcrypto; CREATE EXTENSION IF NOT EXISTS citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");

    const url = (user: string, pw?: string) => `postgresql://${user}${pw ? `:${pw}` : ""}@127.0.0.1:${port}/mirasa`;
    migrateUrl = url("mirasa_migrate", pass.migrate);
    await runMigrations({ databaseUrl: migrateUrl, dir: migrationsDir, logger: { log: () => undefined } });
    superPool = new Pool({ connectionString: url("mirasa_super"), max: 2 });
    appPool = new Pool({ connectionString: url("mirasa_app", pass.app), max: 3 });
    authPool = new Pool({ connectionString: url("mirasa_auth", pass.auth), max: 2 });
    opsPool = new Pool({ connectionString: url("mirasa_ops", pass.ops), max: 2 });
    pools.push(superPool, appPool, authPool, opsPool);

    for (const owner of Object.values(owners)) {
      const res = await superPool.query<{ id: string }>(
        `INSERT INTO public.accounts (auth_user_id, email, status, verified_via, verified_at, grant_status)
         VALUES ($1, $2, 'verified', 'email_otp', now(), 'granted') RETURNING id`,
        [owner.user.id, owner.user.email],
      );
      owner.accountId = res.rows[0]!.id;
      owner.token = randomBytes(24).toString("base64url");
      await authPool.query(`INSERT INTO public.ba_user (id, name, email, email_verified) VALUES ($1, 'Owner', $2, true)`, [owner.user.id, owner.user.email]);
      await authPool.query(
        `INSERT INTO public.ba_session (id, token, user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')`,
        [randomUUID(), owner.token, owner.user.id],
      );
    }

    const listing = async (owner: string, slug: string, modified: string, price: number | null) => {
      const res = await superPool.query<{ id: string }>(
        `INSERT INTO public.listings (slug, owner_account_id, site_id, status, title, property_type,
                                      list_price, list_price_frequency, published_at, modification_timestamp)
         VALUES ($1, $2, $1, 'published', $3, 'ResidentialLease', $4, 'Monthly', now(), $5) RETURNING id`,
        [slug, owner, `Title ${slug}`, price, modified],
      );
      const id = res.rows[0]!.id;
      await superPool.query(`INSERT INTO public.listing_private (listing_id, unit_number, stack, unparsed_address) VALUES ($1, '16-15', 'A', '1 Secret St')`, [id]);
      return id;
    };
    // All start published (the owner-notify trigger only accepts leads/questions
    // on published listings); A's second listing is moved to draft below.
    ids.aLive = await listing(owners.a.accountId, "dash-a-live", "2026-12-20T00:00:00Z", 15_000_000);
    ids.aDraft = await listing(owners.a.accountId, "dash-a-draft", "2026-12-21T00:00:00Z", null);
    ids.bLive = await listing(owners.b.accountId, "dash-b-live", "2026-12-22T00:00:00Z", 9_000_000);

    const lead = async (listingId: string, name: string, intent: string | null, createdAt: string, status = "new") => {
      await superPool.query(
        `INSERT INTO public.leads (listing_id, visitor_id, name, phone_e164, email, source, context,
                                   consent_notice_version, consent_notice_digest, consented_at,
                                   contact_hash, status, created_at)
         VALUES ($1, gen_random_uuid(), $2, '+84900000000', 'visitor@example.com', 'page_form', $3,
                 'v1', 'digest', now(), $4, $5, $6)`,
        [listingId, name, intent ? { intent } : null, createHash("sha256").update(randomUUID()).digest(), status, createdAt],
      );
    };
    await lead(ids.aLive, "Lan", "viewing", "2026-12-21T01:00:00Z");
    await lead(ids.aLive, "Minh", null, "2026-12-21T03:00:00Z");
    await lead(ids.aLive, "Spammer", "offer", "2026-12-21T04:00:00Z", "spam");
    await lead(ids.aLive, "Hoa", "offer", "2026-12-21T02:00:00Z");
    await lead(ids.bLive, "B-visitor", "question", "2026-12-22T01:00:00Z");

    const question = async (listingId: string, text: string, status: string) => {
      await superPool.query(
        `INSERT INTO public.listing_questions (listing_id, question_text, dedupe_hash, status) VALUES ($1, $2, $3, $4)`,
        [listingId, text, createHash("sha256").update(text).digest(), status],
      );
    };
    await question(ids.aLive, "Có chỗ đậu xe không?", "open");
    await question(ids.aLive, "Phí quản lý bao nhiêu?", "sent");
    await question(ids.aLive, "Cho nuôi mèo không?", "answered");
    await question(ids.aLive, "spam?", "spam");
    await question(ids.bLive, "B question", "open");

    await superPool.query(`UPDATE public.listings SET status = 'draft', published_at = NULL WHERE id = $1`, [ids.aDraft]);
  }, 120_000);

  afterAll(async () => {
    await Promise.all(pools.map((p) => p.end().catch(() => undefined)));
    if (dataDir) {
      try {
        execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-m", "immediate", "stop"], { stdio: "ignore" });
      } catch {
        /* already stopped */
      }
    }
    if (rootDir) rmSync(rootDir, { recursive: true, force: true });
  });

  it("applies every migration cleanly and a second run is a no-op", async () => {
    const files = loadMigrationFiles(migrationsDir);
    expect(files.map((f) => f.version)).toContain("011_account_owner_dashboard.sql");
    const again = await runMigrations({ databaseUrl: migrateUrl, dir: migrationsDir, logger: { log: () => undefined } });
    expect(again).toEqual({ newlyApplied: 0, skipped: files.length, total: files.length });
    const applied = await superPool.query<{ version: string }>(`SELECT version FROM schema_migrations ORDER BY version`);
    expect(applied.rows.map((r) => r.version)).toEqual(files.map((f) => f.version));
    // The definer functions are hardened.
    const fns = await superPool.query<{ proname: string; prosecdef: boolean; proconfig: string[] }>(
      `SELECT proname, prosecdef, proconfig FROM pg_proc
        WHERE proname IN ('account_list_owned_listings', 'account_list_recent_leads', 'account_list_listings', 'account_list_leads') ORDER BY proname`,
    );
    expect(fns.rows).toHaveLength(4);
    for (const fn of fns.rows) {
      expect(fn.prosecdef).toBe(true);
      expect(fn.proconfig).toContain("search_path=pg_catalog, public, pg_temp");
    }
  });

  it("owner A sees their published + draft listings with accurate counts and recent leads", async () => {
    const store = createPgAccountStore({ app: appPool, auth: authPool });
    const listings = await store.listOwnedListings(owners.a.token);
    expect(listings.map((l) => [l.slug, l.status, l.lead_count, l.open_question_count])).toEqual([
      ["dash-a-draft", "draft", 0, 0],
      ["dash-a-live", "published", 3, 2],
    ]);
    expect(listings[1]).toMatchObject({ list_price: 15_000_000, list_price_currency: "VND", list_price_frequency: "Monthly" });
    expect(listings[0]!.published_at).toBeNull();
    for (const l of listings) {
      expect(Object.keys(l).sort()).toEqual(Object.keys(LISTING).sort());
    }

    const leads = await store.listRecentLeads(owners.a.token);
    expect(leads.map((l) => [l.name, l.intent, l.listing_slug])).toEqual([
      ["Minh", null, "dash-a-live"],
      ["Hoa", "offer", "dash-a-live"],
      ["Lan", "viewing", "dash-a-live"],
    ]);
    for (const l of leads) {
      expect(Object.keys(l).sort()).toEqual(Object.keys(LEAD).sort());
    }

    // The full handler with the real store, as the browser sees it.
    const res = await handleAccountSummaryGet(new Request(`${ORIGIN}/api/account/summary?account_id=${owners.b.accountId}`), {
      resolveSession: async (): Promise<AuthSession> => ({ sessionToken: owners.a.token, userId: owners.a.user.id, user: owners.a.user }),
      store,
      origin: ORIGIN,
    });
    expect(res.status).toBe(200);
    const parsed = parseAccountSummary(await res.json());
    expect(parsed.kind).toBe("signed_in");
    if (parsed.kind !== "signed_in") return;
    expect(parsed.summary.owner_dashboard).toBe("ready");
    expect(parsed.summary.owned_listings.map((l) => l.slug)).toEqual(["dash-a-draft", "dash-a-live"]);
    expect(parsed.summary.recent_leads.map((l) => l.name)).toEqual(["Minh", "Hoa", "Lan"]);
    const raw = JSON.stringify(parsed.summary);
    for (const secret of ["+84900000000", "visitor@example.com", "16-15", "1 Secret St", "dash-b-live", "B-visitor"]) {
      expect(raw).not.toContain(secret);
    }
  });

  it("isolates accounts strictly: B sees none of A's rows, a new account sees nothing", async () => {
    const store = createPgAccountStore({ app: appPool, auth: authPool });
    const bListings = await store.listOwnedListings(owners.b.token);
    expect(bListings.map((l) => l.slug)).toEqual(["dash-b-live"]);
    expect(bListings[0]).toMatchObject({ lead_count: 1, open_question_count: 1 });
    const bLeads = await store.listRecentLeads(owners.b.token);
    expect(bLeads.map((l) => l.name)).toEqual(["B-visitor"]);
    expect(JSON.stringify([bListings, bLeads])).not.toMatch(/dash-a-|"Lan"|"Hoa"|"Minh"/);

    expect(await store.listOwnedListings(owners.c.token)).toEqual([]);
    expect(await store.listRecentLeads(owners.c.token)).toEqual([]);
    // An account id is not a credential, and neither is a missing token.
    await expect(store.listOwnedListings(owners.a.accountId)).rejects.toMatchObject({ code: "28000" });
    await expect(appPool.query(`SELECT * FROM public.account_list_listings(NULL)`)).rejects.toMatchObject({ code: "28000" });

    const res = await handleAccountSummaryGet(new Request(`${ORIGIN}/api/account/summary`), {
      resolveSession: async (): Promise<AuthSession> => ({ sessionToken: owners.c.token, userId: owners.c.user.id, user: owners.c.user }),
      store,
      origin: ORIGIN,
    });
    expect(await res.json()).toMatchObject({ owner_dashboard: "ready", owned_listings: [], recent_leads: [] });
  });

  it("caps the lead list between 1 and 50", async () => {
    const one = await appPool.query(`SELECT * FROM public.account_list_leads($1, 1)`, [owners.a.token]);
    expect(one.rows).toHaveLength(1);
    const zero = await appPool.query(`SELECT * FROM public.account_list_leads($1, 0)`, [owners.a.token]);
    expect(zero.rows).toHaveLength(1);
    const nullLimit = await appPool.query(`SELECT * FROM public.account_list_leads($1, NULL)`, [owners.a.token]);
    expect(nullLimit.rows).toHaveLength(3);
    const src = loadMigrationFiles(migrationsDir).find((f) => f.version === "011_account_owner_dashboard.sql")!.sql;
    expect(src).toContain("LEAST(GREATEST(COALESCE(p_limit, 20), 1), 50)");
  });

  it("keeps mirasa_app least-privilege: no raw SELECT on listings or listing_private", async () => {
    await expect(appPool.query(`SELECT id FROM public.listings LIMIT 1`)).rejects.toMatchObject({ code: "42501" });
    await expect(appPool.query(`SELECT listing_id FROM public.listing_private LIMIT 1`)).rejects.toMatchObject({ code: "42501" });
    const priv = await superPool.query<{ ok: boolean }>(`SELECT has_table_privilege('mirasa_app', 'public.listings', 'SELECT') AS ok`);
    expect(priv.rows[0]!.ok).toBe(false);
    // PUBLIC has no EXECUTE; the UUID readers from 011 are left to mirasa_ops.
    await expect(appPool.query(`SELECT * FROM public.account_list_owned_listings($1)`, [owners.a.accountId])).rejects.toMatchObject({ code: "42501" });
    await expect(authPool.query(`SELECT * FROM public.account_list_owned_listings($1)`, [owners.a.accountId])).rejects.toMatchObject({ code: "42501" });
    await expect(authPool.query(`SELECT * FROM public.account_list_recent_leads($1)`, [owners.a.accountId])).rejects.toMatchObject({ code: "42501" });
    const ops = await opsPool.query(`SELECT * FROM public.account_list_owned_listings($1)`, [owners.a.accountId]);
    expect(ops.rows).toHaveLength(2);
  });
});
