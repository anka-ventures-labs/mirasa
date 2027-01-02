/**
 * PR2 Slice B2 gate: first-touch referral cookie, sign-in completion bridge,
 * account summary, and the browser adapters' wire alignment with A5 and B3.
 *
 * The last block runs the whole referral journey against real PostgreSQL 17
 * (migrations 001..006, real role pools). It is skipped without PG17 binaries
 * locally and required when `CI` or `MIRASA_REQUIRE_PG17=1` is set.
 */
import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Pool } from "pg";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import copyJson from "../../contracts/copy.json";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import { handleReferralVisit } from "@/app/r/[code]/handler";
import { handleReferralCapturePost } from "@/app/api/referral/capture/handler";
import { handleAccountSummaryGet } from "@/app/api/account/summary/handler";
import { handleCompleteSignupPost } from "@/app/api/account/complete-signup/handler";
import { handleMiraTurnPost, miraTurnRequestSchema } from "@/app/api/mira/turn/handler";
import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { resetBetterAuthForTest, setOtpSenderForTest } from "@/lib/auth/better-auth";
import { closeAllPools } from "@/lib/db/pool";
import {
  decodeFirstTouch,
  encodeFirstTouch,
  normalizeReferralCode,
  safeNextPath,
} from "@/app/api/referral/_lib/first-touch";
import {
  SIGNUP_CONSENT_NOTICE_KEY,
  signupConsentNotice,
  signupConsentNoticeVersion,
} from "@/app/api/account/_lib/consent";
import type { AuthSession, AuthUser } from "@/app/api/account/_lib/session";
import {
  createPgAccountStore,
  type AccountRow,
  type AccountStore,
  type BootstrapPendingAccountInput,
  type SignupConsentReceipt,
} from "@/app/api/account/_lib/store";
import { leadRequestSchema } from "@/lib/leads/service";
import {
  isCompleteQuickAnswer,
  parseAccountSummary,
  parseMiraTurnResponse,
  parseQuickResponse,
  quickResultCoversChip,
  requestQuickAnswer,
  sendMiraTurn,
  toLeadWire,
  toMiraTurnWire,
  toQuestionWire,
  type AnswerCopy,
  type LeadRequest,
} from "@/lib/listings/client-api";
import { buildQuickChips } from "@/lib/listings/quick";
import type { ListingV1 } from "@/lib/listings/schema";
import { handleMiraQuickPost, quickQuestionRequestSchema } from "@/lib/mira/quick-handler";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { questionCreateSchema } from "@/lib/questions/service";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import type { CompleteAccountSignupResult } from "@/lib/referrals";
import { createPgTurnStore } from "@/lib/turn/store";
import { runMigrations } from "../scripts/migrate.mjs";

const ORIGIN = "http://127.0.0.1:3110";
const SECRET = "b2-test-first-touch-secret-0123456789";
const CODE = "MIRA-0123456789ABCDEF";
const ZR3 = zr3FixtureJson as unknown as ListingDossierV1;
const EN_ANSWER_COPY: AnswerCopy = copyJson.locales.en.mira.responses;
const VI_ANSWER_COPY: AnswerCopy = copyJson.locales.vi.mira.responses;

function setCookies(res: Response): string[] {
  return res.headers.getSetCookie();
}

function cookiePair(setCookie: string): string {
  return setCookie.split(";")[0];
}

// ---------------------------------------------------------------------------
// 1. First-touch referral attribution
// ---------------------------------------------------------------------------

describe("B2 first-touch referral cookie", () => {
  const visit = (url: string, cookie?: string) =>
    handleReferralVisit(
      new Request(`${ORIGIN}${url}`, { headers: cookie ? { cookie } : {} }),
      decodeURIComponent(url.split("/r/")[1].split("?")[0]),
      { secret: SECRET, secure: false },
    );

  it("sets a signed HttpOnly SameSite=Lax 90-day cookie on the first visit and redirects to sign-up", () => {
    const res = visit(`/r/${CODE}`);
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/signin?mode=signup");
    const ft = setCookies(res).find((c) => c.startsWith("mirasa_ft="));
    expect(ft).toBeDefined();
    expect(ft).toMatch(/HttpOnly/);
    expect(ft).toMatch(/SameSite=Lax/);
    expect(ft).toMatch(/Path=\//);
    expect(ft).toMatch(/Max-Age=7776000/);
    const value = decodeURIComponent(cookiePair(ft!).split("=")[1]);
    expect(decodeFirstTouch(value, { secret: SECRET })?.code).toBe(CODE);
  });

  it("uses the __Host- prefix with Secure on HTTPS", () => {
    const res = handleReferralVisit(new Request(`https://mirasa.example/r/${CODE}`), CODE, {
      secret: SECRET,
      secure: true,
    });
    const ft = setCookies(res).find((c) => c.startsWith("__Host-mirasa_ft="));
    expect(ft).toMatch(/; Secure/);
    expect(ft).not.toMatch(/Domain=/i);
  });

  it("NEVER overwrites an existing valid first-touch cookie", () => {
    const existing = `mirasa_ft=${encodeURIComponent(encodeFirstTouch("MIRA-AAAAAAAAAAAAAAAA", Math.floor(Date.now() / 1000), SECRET))}`;
    const res = visit(`/r/${CODE}`, existing);
    expect(res.status).toBe(302);
    expect(setCookies(res).some((c) => c.includes("mirasa_ft="))).toBe(false);
  });

  it("replaces a tampered or expired cookie (it was never a valid first touch)", () => {
    const tampered = encodeFirstTouch("MIRA-AAAAAAAAAAAAAAAA", Math.floor(Date.now() / 1000), "another-secret-xxxxxxxx");
    expect(setCookies(visit(`/r/${CODE}`, `mirasa_ft=${encodeURIComponent(tampered)}`)).some((c) => c.startsWith("mirasa_ft="))).toBe(true);
    const old = encodeFirstTouch("MIRA-AAAAAAAAAAAAAAAA", Math.floor(Date.now() / 1000) - 91 * 86400, SECRET);
    expect(setCookies(visit(`/r/${CODE}`, `mirasa_ft=${encodeURIComponent(old)}`)).some((c) => c.startsWith("mirasa_ft="))).toBe(true);
  });

  it("validates the full code grammar before normalising", () => {
    expect(normalizeReferralCode("mira-0123456789abcdef")).toBe(CODE);
    for (const bad of ["MIRA-0123", "MIRA-0123456789ABCDEG", "REF-0123456789ABCDEF", "MIRA-0123456789ABCDEF0", " x MIRA-0123456789ABCDEF", "", null]) {
      expect(normalizeReferralCode(bad)).toBeNull();
    }
    const res = visit("/r/not-a-code");
    expect(res.status).toBe(302);
    expect(setCookies(res).some((c) => c.includes("mirasa_ft="))).toBe(false);
  });

  it("keeps a safe relative ?next= and rejects open redirects", () => {
    const ok = visit(`/r/${CODE}?next=${encodeURIComponent("/p/zr3-1615?view=living")}&lang=en`);
    expect(ok.headers.get("location")).toBe(
      `/signin?mode=signup&next=${encodeURIComponent("/p/zr3-1615?view=living")}&lang=en`,
    );
    for (const evil of [
      "https://evil.com",
      "//evil.com",
      "/safe/..//evil.com",
      "/%2e%2e//evil.com",
      "///evil.com",
      "/\\evil.com",
      "\\\\evil.com",
      "javascript:alert(1)",
      "/%0d%0aSet-Cookie:x=1",
      "/api/auth/sign-out",
      "/r/MIRA-0123456789ABCDEF",
      "http:/evil.com",
    ]) {
      const res = visit(`/r/${CODE}?next=${encodeURIComponent(evil)}`);
      const location = res.headers.get("location") ?? "";
      expect(location.startsWith("/signin?mode=signup")).toBe(true);
      expect(location).not.toContain("evil");
      expect(new URL(location, "https://mirasa.example").origin).toBe("https://mirasa.example");
    }
    expect(safeNextPath("/%0d%0aSet-Cookie:x=1")).toBe("/%0d%0aSet-Cookie:x=1"); // stays an encoded same-origin path
    expect(safeNextPath("/p/zr3-1615\r\nX: y")).toBeNull();
  });

  it("POST /api/referral/capture follows the same first-touch rule and requires Origin", async () => {
    const post = (body: unknown, headers: Record<string, string> = { origin: ORIGIN }) =>
      handleReferralCapturePost(
        new Request(`${ORIGIN}/api/referral/capture`, { method: "POST", headers, body: JSON.stringify(body) }),
        { allowedOrigins: [ORIGIN], secret: SECRET, secure: false },
      );

    expect((await post({ code: CODE }, {})).status).toBe(403);
    expect((await post({ code: CODE }, { origin: "https://evil.com" })).status).toBe(403);
    expect((await post({ code: "nope" })).status).toBe(400);

    const first = await post({ code: CODE.toLowerCase() });
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ ok: true, captured: true, code: CODE });
    const cookie = cookiePair(setCookies(first)[0]);

    const second = await post({ code: "MIRA-FFFFFFFFFFFFFFFF" }, { origin: ORIGIN, cookie });
    expect(await second.json()).toEqual({ ok: true, captured: false, code: CODE });
    expect(setCookies(second)).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Account routes with a recording store
// ---------------------------------------------------------------------------

const VERIFIED_USER: AuthUser = { id: "ba_user_1", email: "ana@example.com", emailVerified: true, name: "Ana" };
const VERIFIED_SESSION: AuthSession = { sessionToken: "test-session-token", userId: VERIFIED_USER.id, user: VERIFIED_USER };

function recordingStore(initial: AccountRow | null = null) {
  let account = initial;
  const calls = {
    bootstrap: [] as BootstrapPendingAccountInput[],
    complete: 0,
    consent: [] as SignupConsentReceipt[],
    balances: 0,
  };
  const completed: CompleteAccountSignupResult = {
    kind: "completed",
    source: "executed",
    grantStatus: "granted",
    granted: { tourCredits: 1, chatMessages: 10 },
    referral: "rewarded",
    referralCode: "MIRA-1111111111111111",
  };
  const store: AccountStore = {
    async findAccountByAuthUserId() {
      return account;
    },
    async bootstrapPendingAccount(input) {
      calls.bootstrap.push(input);
      account = { id: "11111111-1111-4111-8111-111111111111", status: "pending", grantStatus: null };
      return account.id;
    },
    async resolveVerifiedVia() {
      return "email_otp";
    },
    async findAtumSubject() {
      return null;
    },
    async completeSignup() {
      calls.complete += 1;
      const replay = account?.status === "verified";
      account = { id: account!.id, status: "verified", grantStatus: "granted" };
      return replay ? { ...completed, source: "replayed" } : completed;
    },
    async recordSignupConsent(receipt) {
      calls.consent.push(receipt);
    },
    async getBalances() {
      calls.balances += 1;
      return {
        tour_credit: { available: 2, reserved: 1, consumed: 0 },
        chat_message: { available: 7, reserved: 0, consumed: 3 },
      };
    },
    async getReferralSummary(_id, origin) {
      return {
        referralCode: "MIRA-1111111111111111",
        inviteLink: `${origin}/r/MIRA-1111111111111111`,
        referredCount: 4,
        rewardedCount: 3,
        inReviewCount: 1,
        tourCreditsEarned: 3,
      };
    },
    async listOwnedListings() {
      return [];
    },
    async listRecentLeads() {
      return [];
    },
  };
  return { store, calls };
}

const throwingStore = new Proxy({} as AccountStore, {
  get() {
    return () => {
      throw new Error("store must not be touched");
    };
  },
});

describe("B2 GET /api/account/summary", () => {
  const get = (options: Parameters<typeof handleAccountSummaryGet>[1]) =>
    handleAccountSummaryGet(new Request(`${ORIGIN}/api/account/summary`), { origin: ORIGIN, ...options });

  it("answers signed-out visitors with 200 { authenticated: false } and no database access", async () => {
    const res = await get({ resolveSession: async () => null, store: throwingStore });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ authenticated: false });
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  it("reports a pending account as not completed", async () => {
    const { store } = recordingStore({ id: "a", status: "pending", grantStatus: null });
    const res = await get({ resolveSession: async () => VERIFIED_SESSION, store });
    expect(await res.json()).toEqual({ authenticated: true, completed: false, status: "pending" });
  });

  it("returns the exact B1 balances and COUNT(*) referral summary when signed in", async () => {
    const { store } = recordingStore({ id: "a", status: "verified", grantStatus: "granted" });
    const res = await get({ resolveSession: async () => VERIFIED_SESSION, store });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toEqual({
      authenticated: true,
      completed: true,
      status: "verified",
      grant_status: "granted",
      balances: {
        tour_credit: { available: 2, reserved: 1, consumed: 0 },
        chat_message: { available: 7, reserved: 0, consumed: 3 },
      },
      chat: { available: 7, allowance: 10 },
      referral: {
        code: "MIRA-1111111111111111",
        invite_path: "/r/MIRA-1111111111111111",
        invite_url: `${ORIGIN}/r/MIRA-1111111111111111`,
        referred_count: 4,
        rewarded_count: 3,
        in_review_count: 1,
        tour_credits_earned: 3,
      },
      owner_dashboard: "ready",
      owned_listings: [],
      recent_leads: [],
    });
    const parsed = parseAccountSummary(body);
    expect(parsed.kind).toBe("signed_in");
  });

  it("maps storage failures to 503, never 500", async () => {
    const res = await get({
      resolveSession: async () => VERIFIED_SESSION,
      store: { ...recordingStore().store, findAccountByAuthUserId: async () => Promise.reject(new Error("db down")) },
    });
    expect(res.status).toBe(503);
    expect(parseAccountSummary(await res.json()).kind).toBe("unavailable");
  });
});

describe("B2 POST /api/account/complete-signup", () => {
  const post = (
    store: AccountStore,
    {
      user = VERIFIED_USER,
      cookie,
      origin = ORIGIN,
      ip = "203.0.113.7",
    }: { user?: AuthUser | null; cookie?: string; origin?: string | null; ip?: string } = {},
  ) =>
    handleCompleteSignupPost(
      new Request(`${ORIGIN}/api/account/complete-signup`, {
        method: "POST",
        headers: {
          ...(origin ? { origin } : {}),
          ...(cookie ? { cookie } : {}),
          "x-forwarded-for": ip,
          "content-type": "application/json",
        },
        body: JSON.stringify({ locale: "en" }),
      }),
      {
        resolveAuthUser: async () => user,
        store,
        allowedOrigins: [ORIGIN],
        rateLimitExecutor: createInMemoryRateLimitExecutor(),
        rateLimitSecret: "b2-rate-limit-secret-0123456789",
        abuseHashSecret: "b2-abuse-hash-secret-0123456789",
        firstTouchSecret: SECRET,
        secureCookies: false,
      },
    );

  it("rejects missing Origin, signed-out and unverified callers without touching the store", async () => {
    expect((await post(throwingStore, { origin: null })).status).toBe(403);
    expect((await post(throwingStore, { user: null })).status).toBe(401);
    expect((await post(throwingStore, { user: { ...VERIFIED_USER, emailVerified: false } })).status).toBe(403);
  });

  it("bootstraps once with the server-derived first touch and abuse hashes, completes, records consent and clears the cookie", async () => {
    const { store, calls } = recordingStore();
    const ft = `mirasa_ft=${encodeURIComponent(encodeFirstTouch(CODE, Math.floor(Date.now() / 1000), SECRET))}`;
    const res = await post(store, { cookie: `${ft}; mirasa_did=device-abcdefghijklmnop` });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      outcome: "completed",
      source: "executed",
      grant_status: "granted",
      granted: { tour_credits: 1, chat_messages: 10 },
      referral: "rewarded",
    });
    expect(calls.bootstrap).toHaveLength(1);
    const boot = calls.bootstrap[0];
    expect(boot.refCode).toBe(CODE);
    expect(boot.authUserId).toBe(VERIFIED_USER.id);
    expect(boot.locale).toBe("en");
    expect(boot.ipHash?.length).toBe(32);
    expect(boot.deviceHash?.length).toBe(32);
    expect(boot.ipHash?.toString("hex")).not.toContain("203");
    expect(calls.consent.map((c) => c.purpose)).toEqual(["core", "mira_chat"]);
    expect(calls.consent[0].noticeDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(setCookies(res).some((c) => c.startsWith("mirasa_ft=;") && /Max-Age=0/.test(c))).toBe(true);

    // Idempotent: a repeat replays without a second bootstrap.
    const again = await post(store, { cookie: ft });
    expect(again.status).toBe(200);
    expect((await again.json()).source).toBe("replayed");
    expect(calls.bootstrap).toHaveLength(1);
    expect(calls.complete).toBe(2);
  });

  it("ignores a forged first-touch cookie", async () => {
    const { store, calls } = recordingStore();
    const forged = `mirasa_ft=${encodeURIComponent(encodeFirstTouch(CODE, Math.floor(Date.now() / 1000), "attacker-secret-xxxxxxxx"))}`;
    await post(store, { cookie: forged });
    expect(calls.bootstrap[0].refCode).toBeNull();
  });

  it("refuses a suspended account", async () => {
    const { store } = recordingStore({ id: "a", status: "suspended", grantStatus: "granted" });
    expect((await post(store)).status).toBe(403);
  });

  it("uses dedicated auth_account copy keys for sign-in consent, referral chip, and consumed credits", () => {
    expect(SIGNUP_CONSENT_NOTICE_KEY).toBe("auth_account.signin.consent_notice");
    for (const locale of ["vi", "en"] as const) {
      expect(signupConsentNotice(locale)).toBe(copyJson.locales[locale].auth_account.signin.consent_notice);
      expect(signupConsentNoticeVersion(locale).length).toBeLessThanOrEqual(64);
      expect(copyJson.locales[locale].auth_account.signin.referral_bound_label.length).toBeGreaterThan(0);
      expect(copyJson.locales[locale].auth_account.credits.consumed_label).toContain("{count}");
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Browser adapter alignment with A5 and B3
// ---------------------------------------------------------------------------

describe("B2 client-api ↔ A5 wire alignment", () => {
  afterEach(() => vi.unstubAllGlobals());
  const lead: LeadRequest = {
    slug: "zr3-1615",
    locale: "vi",
    source: "page_form",
    name: " Minh Anh ",
    phone: "0912345678",
    email: null,
    zalo: "",
    intent: "viewing",
    preferred_time: null,
    message: "Cuối tuần được không?",
    consent: true,
    consent_notice: "listing.lead_form.privacy_notice",
    copy_version: 1,
    context: null,
    turnstile_token: null,
  };

  it("lead bodies validate against A5's strict leadRequestSchema", () => {
    const wire = toLeadWire(lead);
    const parsed = leadRequestSchema.safeParse(wire);
    expect(parsed.success).toBe(true);
    expect(wire).not.toHaveProperty("email");
    expect(wire).not.toHaveProperty("context");
    expect(wire.intent).toBe("viewing");
    expect(wire.consent_accepted).toBe(true);
    const withContext = toLeadWire({ ...lead, source: "mira_card", context: { view_id: "living" }, turnstile_token: "tok" });
    expect(leadRequestSchema.safeParse(withContext).success).toBe(true);
    // The A3 view shape itself would be rejected by A5 (the mismatch this adapter fixes).
    expect(leadRequestSchema.safeParse(lead).success).toBe(false);
  });

  it("question bodies validate against A5's strict questionCreateSchema", () => {
    const base = {
      slug: "zr3-1615",
      locale: "en" as const,
      field_key: "management_fee_vnd",
      question_text: "What is the management fee?",
      notify_email: null,
      notify_opt_in: false,
      turnstile_token: null,
    };
    expect(questionCreateSchema.safeParse(toQuestionWire(base)).success).toBe(true);
    expect(questionCreateSchema.safeParse(base).success).toBe(false);
    const withNotify = toQuestionWire({ ...base, field_key: null, notify_email: "a@example.com", notify_opt_in: true, turnstile_token: "tok" });
    expect(questionCreateSchema.safeParse(withNotify).success).toBe(true);
    expect(withNotify.notify_opt_in).toBe(true);
    // Opt-in without an address is not sent as an opt-in.
    expect(toQuestionWire({ ...base, notify_opt_in: true }).notify_opt_in).toBe(false);
  });

  it("quick bodies validate and A5 responses become drawer cards", async () => {
    const fetchSpy = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(quickQuestionRequestSchema.safeParse(body).success).toBe(true);
      return handleMiraQuickPost(
        new Request(`${ORIGIN}/api/mira/quick`, { method: "POST", body: JSON.stringify(body) }),
        { loadDossierBySlug: async () => ZR3, rateLimitExecutor: createInMemoryRateLimitExecutor() },
      );
    });
    vi.stubGlobal("fetch", fetchSpy);

    const rent = await requestQuickAnswer({ slug: "zr3-1615", locale: "en", text: "How much is the rent?" }, EN_ANSWER_COPY);
    expect(rent.kind).toBe("answered");
    if (rent.kind !== "answered") return;
    const rentCard = rent.answers.find((a) => a.fieldKey === "list_price");
    expect(rentCard?.state).toBe("confirmed");
    expect(rentCard?.prefix).toBe(EN_ANSWER_COPY.confirmed_prefix);
    expect(rentCard?.text).toMatch(/15/);

    const pets = await requestQuickAnswer({ slug: "zr3-1615", locale: "en", text: "Are pets allowed?" }, EN_ANSWER_COPY);
    expect(pets.kind === "answered" && pets.answers[0].state).toBe("unknown");
    expect(pets.kind === "answered" && pets.answers[0].askOwner?.fieldKey).toBe("pet_policy");

    const other = await requestQuickAnswer({ slug: "zr3-1615", locale: "vi", text: "Gần đây có quán cà phê nào ngon?" }, VI_ANSWER_COPY);
    expect(other.kind).toBe("answered");
    if (other.kind === "answered") {
      expect(other.answers.at(-1)?.askOwner).toBeDefined();
    }

    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it("chip answers use the live result only when it covers the chip's fields", () => {
    const chips = buildQuickChips(ZR3 as unknown as ListingV1, "en");
    const rentChip = chips.find((c) => c.key === "rent_and_deposit")!;
    const covering = parseQuickResponse(
      { ok: true, kind: "compound", field_keys: ["list_price", "deposit_months"], cards: [{ kind: "fact.card", field_key: "list_price", label: "Rent", state: "confirmed", display: "15,000,000 VND", caveats: [] }], effects: [] },
      EN_ANSWER_COPY,
      "en",
    );
    expect(quickResultCoversChip(covering, rentChip.answers)).toBe(true);
    const partial = parseQuickResponse(
      { ok: true, kind: "single_field", field_keys: ["list_price"], cards: [{ kind: "fact.card", field_key: "list_price", label: "Rent", state: "confirmed", display: "x", caveats: [] }], effects: [] },
      EN_ANSWER_COPY,
      "en",
    );
    expect(quickResultCoversChip(partial, rentChip.answers)).toBe(false);
  });

  it("only complete, unambiguous Tier-0 matches are answered free for signed-in users (§4.8)", async () => {
    const ask = async (text: string) =>
      parseQuickResponse(
        await (
          await handleMiraQuickPost(new Request(`${ORIGIN}/api/mira/quick`, { method: "POST", body: JSON.stringify({ slug: "zr3-1615", text, locale: "en" }) }), {
            loadDossierBySlug: async () => ZR3,
            rateLimitExecutor: createInMemoryRateLimitExecutor(),
          })
        ).json(),
        EN_ANSWER_COPY,
        "en",
      );
    expect(isCompleteQuickAnswer(await ask("How much is the rent?"))).toBe(true);
    expect(isCompleteQuickAnswer(await ask("Are pets allowed?"))).toBe(false);
    expect(isCompleteQuickAnswer(await ask("Is the neighbourhood quiet at night?"))).toBe(false);
    expect(isCompleteQuickAnswer(await ask("What is the rent and are pets allowed?"))).toBe(false);
    expect(isCompleteQuickAnswer({ kind: "unavailable" })).toBe(false);
  });

  it("A5 tour commands become tap-to-run effects", () => {
    const res = parseQuickResponse(
      { ok: true, kind: "tour_command", field_keys: [], cards: [], effects: [{ kind: "tour.command", cmd: "jump", view_id: "living", label: "Living room" }, { kind: "tour.command", cmd: "jump", view_id: "javascript:x()" }] },
      EN_ANSWER_COPY,
      "en",
    );
    expect(res).toMatchObject({ kind: "answered", effects: [{ cmd: "jump", view_id: "living" }] });
    expect(res.kind === "answered" && res.effects).toHaveLength(1);
  });
});

describe("B2 client-api ↔ B3 /api/mira/turn alignment", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("turn bodies validate against B3's strict miraTurnRequestSchema with a UUID idempotency key", () => {
    const clientTurnId = randomUUID();
    const wire = toMiraTurnWire({ slug: "zr3-1615", locale: "vi", text: "  Phòng khách rộng không? ", clientTurnId });
    expect(miraTurnRequestSchema.safeParse(wire).success).toBe(true);
    expect(wire.client_turn_id).toBe(clientTurnId);
    expect(wire.text).toBe("Phòng khách rộng không?");
    const withConversation = toMiraTurnWire({ slug: "zr3-1615", locale: "en", text: "hi", clientTurnId, conversationId: randomUUID() });
    expect(miraTurnRequestSchema.safeParse(withConversation).success).toBe(true);
  });

  it("parses a committed turn with cards, tour.jump / tour.open_photo effects and the remaining count", () => {
    const result = parseMiraTurnResponse(
      200,
      {
        ok: true,
        completion_only: true,
        turn_id: "t-1",
        conversation_id: "c-1",
        status: "committed",
        gate_outcome: "passed",
        tier: "lc2",
        text: "Rent is 15,000,000 VND per month.",
        parts: [{ type: "text", text: "Rent is 15,000,000 VND per month." }],
        effects: [
          { type: "fact.card", field_key: "list_price", label: "Rent", state: "confirmed", display: "15,000,000 VND", provenance: "owner", provenance_label: "Owner", caveats: ["Taxes and fees not included."] },
          { type: "tour.jump", effect_id: "e1", view_id: "living", label: "Living room" },
          { type: "tour.open_photo", effect_id: "e2", photo_id: "p-03", view_id: "living", label: "Kitchen" },
          { type: "tour.jump", effect_id: "e3", view_id: "../../etc", label: "x" },
          { type: "lead.offer", reason: "viewing", listing_slug: "zr3-1615" },
        ],
        charged: true,
        replayed: false,
        messages_remaining: 9,
      },
      EN_ANSWER_COPY,
      "en",
    );
    expect(result).toMatchObject({
      kind: "answered",
      text: "Rent is 15,000,000 VND per month.",
      messagesRemaining: 9,
      charged: true,
      contact: true,
      effects: [
        { effect_id: "e1", cmd: "jump", view_id: "living" },
        { effect_id: "e2", cmd: "open_photo", photo_id: "p-03" },
      ],
      cards: [{ fieldKey: "list_price", state: "confirmed", prefix: EN_ANSWER_COPY.confirmed_prefix, note: "Taxes and fees not included." }],
    });
  });

  it("maps the 0-message limit, rate limit, resting and refusals", () => {
    expect(parseMiraTurnResponse(429, { ok: false, error: "quota_exhausted", charged: false }, EN_ANSWER_COPY, "en").kind).toBe("quota_exhausted");
    expect(parseMiraTurnResponse(429, { ok: false, error: "rate_limited" }, EN_ANSWER_COPY, "en").kind).toBe("rate_limited");
    expect(parseMiraTurnResponse(401, { ok: false, error: "unauthenticated" }, EN_ANSWER_COPY, "en").kind).toBe("unauthenticated");
    expect(parseMiraTurnResponse(403, { ok: false, error: "consent_required" }, EN_ANSWER_COPY, "en").kind).toBe("consent_required");
    expect(parseMiraTurnResponse(409, { ok: false, error: "turn_in_progress" }, EN_ANSWER_COPY, "en").kind).toBe("in_progress");
    const resting = parseMiraTurnResponse(
      200,
      { ok: true, turn_id: "t", conversation_id: "c", status: "fallback", gate_outcome: "fallback", text: "…", effects: [], charged: false, replayed: false, resting: true },
      EN_ANSWER_COPY,
      "en",
    );
    expect(resting).toMatchObject({ kind: "answered", resting: true, fallback: true, charged: false, messagesRemaining: null });
  });

  it("a signed-out send through the real B3 route reads as unauthenticated (zero model calls)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) =>
        handleMiraTurnPost(
          new Request(`${ORIGIN}/api/mira/turn`, { method: "POST", headers: { origin: ORIGIN }, body: String(init.body) }),
          { resolveSession: async () => null, allowedOrigins: [ORIGIN] },
        ),
      ),
    );
    const result = await sendMiraTurn({ slug: "zr3-1615", locale: "vi", text: "Xin chào", clientTurnId: randomUUID() }, VI_ANSWER_COPY);
    expect(result.kind).toBe("unauthenticated");
  });

  it("network failure is reported so the drawer can retry with the same key", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => Promise.reject(new TypeError("offline"))));
    expect((await sendMiraTurn({ slug: "zr3-1615", locale: "vi", text: "x", clientTurnId: randomUUID() }, VI_ANSWER_COPY)).kind).toBe("network");
  });
});

// ---------------------------------------------------------------------------
// 4. Referral end to end on real PostgreSQL 17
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
  throw new Error("PostgreSQL 17 binaries are required for the B2 referral end-to-end gate.");
}
if (!PG_AVAILABLE) {
  console.warn("[account-referral] PostgreSQL 17 not found; skipping the end-to-end block.");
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

describe.skipIf(!PG_AVAILABLE)("B2 referral end to end (real PG17)", () => {
  let rootDir = "";
  let dataDir = "";
  const pools: Pool[] = [];
  let superPool: Pool;
  let appPool: Pool;
  let authPool: Pool;
  let appUrl = "";
  let authUrl = "";
  const PEPPER = "b2-test-identity-pepper-0123456789";

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-"));
    dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(dataDir, { recursive: true, mode: 0o700 });
    mkdirSync(sock, { recursive: true, mode: 0o700 });
    const port = await freePort();
    const pass = { migrate: randomBytes(10).toString("hex"), app: randomBytes(10).toString("hex"), auth: randomBytes(10).toString("hex"), ops: randomBytes(10).toString("hex") };

    execFileSync(pgBin("initdb")!, ["-D", dataDir, "--username", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust"], { stdio: "pipe" });
    writeFileSync(
      path.join(dataDir, "postgresql.auto.conf"),
      [`listen_addresses = '127.0.0.1'`, `port = ${port}`, `unix_socket_directories = '${sock}'`, "max_connections = 40", "fsync = off", "synchronous_commit = off", "full_page_writes = off"].join("\n") + "\n",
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
    await runMigrations({ databaseUrl: url("mirasa_migrate", pass.migrate), dir: path.resolve(__dirname, "../database/migrations"), logger: { log: () => undefined } });
    appUrl = url("mirasa_app", pass.app);
    authUrl = url("mirasa_auth", pass.auth);
    superPool = new Pool({ connectionString: url("mirasa_super"), max: 2 });
    appPool = new Pool({ connectionString: url("mirasa_app", pass.app), max: 4 });
    authPool = new Pool({ connectionString: url("mirasa_auth", pass.auth), max: 4 });
    pools.push(superPool, appPool, authPool);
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

  async function createBaUser(email: string): Promise<AuthUser> {
    const id = `ba_${randomUUID()}`;
    await authPool.query(`INSERT INTO public.ba_user (id, name, email, email_verified) VALUES ($1, $2, $3, true)`, [id, "Tester", email]);
    return { id, email, emailVerified: true, name: "Tester" };
  }

  const rateLimitExecutor = createInMemoryRateLimitExecutor();

  function complete(user: AuthUser, { cookie, ip }: { cookie?: string; ip: string }) {
    return handleCompleteSignupPost(
      new Request(`${ORIGIN}/api/account/complete-signup`, {
        method: "POST",
        headers: { origin: ORIGIN, "x-forwarded-for": ip, ...(cookie ? { cookie } : {}) },
        body: JSON.stringify({ locale: "vi" }),
      }),
      {
        resolveAuthUser: async () => user,
        store: createPgAccountStore({ app: appPool, auth: authPool }),
        allowedOrigins: [ORIGIN],
        rateLimitExecutor,
        rateLimitSecret: "b2-rate-limit-secret-0123456789",
        abuseHashSecret: PEPPER,
        identityPepper: PEPPER,
        referralCodeSalt: "b2-test-salt",
        firstTouchSecret: SECRET,
        secureCookies: false,
      },
    );
  }

  async function summary(user: AuthUser) {
    const sessionToken = randomBytes(24).toString("base64url");
    await authPool.query(
      `INSERT INTO public.ba_session (id, token, user_id, expires_at) VALUES ($1, $2, $3, now() + interval '1 hour')`,
      [randomUUID(), sessionToken, user.id],
    );
    const res = await handleAccountSummaryGet(new Request(`${ORIGIN}/api/account/summary`), {
      resolveSession: async () => ({ sessionToken, userId: user.id, user }),
      store: createPgAccountStore({ app: appPool, auth: authPool }),
      origin: ORIGIN,
    });
    expect(res.status).toBe(200);
    const parsed = parseAccountSummary(await res.json());
    if (parsed.kind !== "signed_in") throw new Error(`expected signed_in, got ${parsed.kind}`);
    expect(parsed.summary.owner_dashboard).toBe("ready");
    return parsed.summary;
  }

  async function countReferrals(referrerAuthId: string) {
    const res = await superPool.query<{ total: number; rewarded: number; held: number }>(
      `SELECT COUNT(*)::int AS total,
              COUNT(*) FILTER (WHERE r.status = 'rewarded')::int AS rewarded,
              COUNT(*) FILTER (WHERE r.status IN ('held_review','pending'))::int AS held
         FROM public.referrals r JOIN public.accounts a ON a.id = r.referrer_id
        WHERE a.auth_user_id = $1 AND r.status <> 'ineligible'`,
      [referrerAuthId],
    );
    return res.rows[0];
  }

  it("invite → first-touch cookie → verified signup → referrer earns; summary equals COUNT(*)", async () => {
    // Browser A: the referrer signs up without a referral.
    const referrer = await createBaUser(`referrer-${randomUUID().slice(0, 6)}@example.com`);
    const r1 = await complete(referrer, { ip: "198.51.100.10", cookie: "mirasa_did=deviceAAAAAAAAAAAAAAAA" });
    expect(r1.status).toBe(200);
    expect(await r1.json()).toMatchObject({ ok: true, source: "executed", grant_status: "granted", granted: { tour_credits: 1, chat_messages: 10 }, referral: null });

    const before = await summary(referrer);
    expect(before.balances.tour_credit).toEqual({ available: 1, reserved: 0, consumed: 0 });
    expect(before.chat).toEqual({ available: 10, allowance: 10 });
    expect(before.referral.code).toMatch(/^MIRA-[0-9A-F]{16}$/);
    expect(before.referral.invite_path).toBe(`/r/${before.referral.code}`);
    expect(before.referral).toMatchObject({ referred_count: 0, rewarded_count: 0, in_review_count: 0, tour_credits_earned: 0 });

    // Browser B: the invitee opens the link, then a second link (never overwrites).
    const visit = handleReferralVisit(new Request(`${ORIGIN}${before.referral.invite_path}`), before.referral.code!, { secret: SECRET, secure: false });
    const cookieB = setCookies(visit).map(cookiePair).join("; ");
    expect(cookieB).toContain("mirasa_ft=");
    const second = handleReferralVisit(new Request(`${ORIGIN}/r/MIRA-FFFFFFFFFFFFFFFF`, { headers: { cookie: cookieB } }), "MIRA-FFFFFFFFFFFFFFFF", { secret: SECRET, secure: false });
    expect(setCookies(second).some((c) => c.startsWith("mirasa_ft="))).toBe(false);

    const referee = await createBaUser(`referee-${randomUUID().slice(0, 6)}@example.com`);
    const r2 = await complete(referee, { ip: "198.51.100.20", cookie: cookieB });
    expect(r2.status).toBe(200);
    expect(await r2.json()).toMatchObject({ ok: true, source: "executed", grant_status: "granted", referral: "rewarded" });
    expect(setCookies(r2).some((c) => c.startsWith("mirasa_ft=;"))).toBe(true);

    // Replay: same result, nothing granted twice.
    const r2b = await complete(referee, { ip: "198.51.100.20", cookie: cookieB });
    expect(await r2b.json()).toMatchObject({ ok: true, source: "replayed", referral: "rewarded" });

    const after = await summary(referrer);
    const counts = await countReferrals(referrer.id);
    expect(after.referral.referred_count).toBe(counts.total);
    expect(after.referral.rewarded_count).toBe(counts.rewarded);
    expect(after.referral.in_review_count).toBe(counts.held);
    expect(after.referral).toMatchObject({ referred_count: 1, rewarded_count: 1, in_review_count: 0, tour_credits_earned: 1 });
    expect(after.balances.tour_credit.available).toBe(2);

    const refereeSummary = await summary(referee);
    expect(refereeSummary.balances.tour_credit.available).toBe(1);
    expect(refereeSummary.chat.available).toBe(10);

    // The bridge recorded chat consent, so B3 admits this account's turns.
    const acct = await appPool.query<{ id: string }>(`SELECT id FROM public.accounts WHERE auth_user_id = $1`, [referee.id]);
    expect((await createPgTurnStore(appPool).checkAccountConsent(acct.rows[0].id)).active).toBe(true);

    const drift = await superPool.query(`SELECT * FROM public.entitlement_drift`);
    expect(drift.rows).toEqual([]);
  });

  it("real Better Auth OTP sign-in → session cookie → bridge and summary through the default resolver and role pools", async () => {
    const saved = { ...process.env };
    Object.assign(process.env, {
      MIRASA_ENV: "development",
      APP_ORIGIN: ORIGIN,
      BETTER_AUTH_URL: ORIGIN,
      BETTER_AUTH_SECRET: "b2-e2e-better-auth-secret-32chars-min",
      MIRASA_PILOT_OWNER_ONLY: "0",
      DATABASE_URL: appUrl,
      AUTH_DATABASE_URL: authUrl,
      IDENTITY_PEPPER: PEPPER,
    });
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.GOOGLE_CLIENT_ID;
    resetBetterAuthForTest();
    try {
      let otp = "";
      setOtpSenderForTest(async (payload) => {
        otp = payload.otp;
      });
      const email = `otp-${randomUUID().slice(0, 6)}@example.com`;
      const headers = { Origin: ORIGIN, "Content-Type": "application/json", "x-forwarded-for": "198.51.100.77" };
      const sent = await authPost(
        new Request(`${ORIGIN}/api/auth/email-otp/send-verification-otp`, { method: "POST", headers, body: JSON.stringify({ email, type: "sign-in" }) }),
      );
      expect(sent.status).toBe(200);
      expect(otp).toMatch(/^\d{6}$/);

      const signedIn = await authPost(
        new Request(`${ORIGIN}/api/auth/sign-in/email-otp`, { method: "POST", headers, body: JSON.stringify({ email, otp }) }),
      );
      expect(signedIn.status).toBe(200);
      const sessionCookie = setCookies(signedIn).map(cookiePair).join("; ");
      expect(sessionCookie).toMatch(/mirasa\.session_token=/);

      // Signed out still answers cleanly through the default resolver.
      const anon = await handleAccountSummaryGet(new Request(`${ORIGIN}/api/account/summary`));
      expect(await anon.json()).toEqual({ authenticated: false });

      const pending = await handleAccountSummaryGet(new Request(`${ORIGIN}/api/account/summary`, { headers: { cookie: sessionCookie } }));
      expect(await pending.json()).toEqual({ authenticated: true, completed: false, status: "missing" });

      const done = await handleCompleteSignupPost(
        new Request(`${ORIGIN}/api/account/complete-signup`, {
          method: "POST",
          headers: { ...headers, cookie: sessionCookie },
          body: JSON.stringify({ locale: "en" }),
        }),
        { rateLimitExecutor, rateLimitSecret: "b2-rate-limit-secret-0123456789" },
      );
      expect(done.status).toBe(200);
      expect(await done.json()).toMatchObject({ ok: true, grant_status: "granted", granted: { tour_credits: 1, chat_messages: 10 } });

      const live = await handleAccountSummaryGet(new Request(`${ORIGIN}/api/account/summary`, { headers: { cookie: sessionCookie } }));
      const parsed = parseAccountSummary(await live.json());
      expect(parsed.kind).toBe("signed_in");
      if (parsed.kind === "signed_in") {
        expect(parsed.summary.chat).toEqual({ available: 10, allowance: 10 });
        expect(parsed.summary.balances.tour_credit.available).toBe(1);
        // The real cookie resolves to a session token migration 012 accepts.
        expect(parsed.summary.owner_dashboard).toBe("ready");
      }
    } finally {
      setOtpSenderForTest(null);
      resetBetterAuthForTest();
      await closeAllPools();
      for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
      Object.assign(process.env, saved);
    }
  });

  it("a referee on the referrer's network is held for review; an alias identity earns nothing", async () => {
    const referrer = await createBaUser(`ref2-${randomUUID().slice(0, 6)}@example.com`);
    await complete(referrer, { ip: "192.0.2.55", cookie: "mirasa_did=deviceBBBBBBBBBBBBBBBB" });
    const { referral } = await summary(referrer);

    const visit = handleReferralVisit(new Request(`${ORIGIN}${referral.invite_path}`), referral.code!, { secret: SECRET, secure: false });
    const ft = setCookies(visit).map(cookiePair).find((c) => c.startsWith("mirasa_ft="))!;
    const sameIp = await createBaUser(`sameip.user+${randomUUID().slice(0, 4)}@gmail.com`);
    const held = await complete(sameIp, { ip: "192.0.2.55", cookie: `${ft}; mirasa_did=deviceCCCCCCCCCCCCCCCC` });
    expect(await held.json()).toMatchObject({ ok: true, referral: "held_review" });

    const afterHeld = await summary(referrer);
    expect(afterHeld.referral).toMatchObject({ referred_count: 1, rewarded_count: 0, in_review_count: 1, tour_credits_earned: 0 });
    expect(afterHeld.balances.tour_credit.available).toBe(1);

    // `same.ip.user@gmail.com` canonicalises to the identity that already earned.
    const alias = await createBaUser(sameIp.email.replace("sameip.user", "s.a.m.e.i.p.user").replace(/\+.*@/, "@"));
    const dup = await complete(alias, { ip: "203.0.113.99" });
    expect(await dup.json()).toMatchObject({ ok: true, grant_status: "duplicate_identity", granted: { tour_credits: 0, chat_messages: 0 } });
    const dupSummary = await summary(alias);
    expect(dupSummary.grant_status).toBe("duplicate_identity");
    expect(dupSummary.balances.tour_credit.available).toBe(0);
    expect(dupSummary.referral.code).toBeNull();
  });
});
