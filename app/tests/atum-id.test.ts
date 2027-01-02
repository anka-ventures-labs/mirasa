/**
 * Atum linking and "Continue with Atum": migration 022, the signed webhook, the founder gate
 * and every route of docs/ATUM_ID_LOGIN.md, on a real PostgreSQL 17 as the real roles.
 * Atum itself is a fake `fetch` that speaks the atum.id/1 and atum.claims wire formats and
 * checks what it receives; the SDK verifies every signature for real.
 */
import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, randomUUID, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { generateClientKeyPair, type AtumIdGeneratedKeyPair } from "@anka-ventures/expert-atum-id";
import { lifecycleV2SigningInput } from "@anka-ventures/expert-atum-id/lifecycle";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { handleCompleteSignupPost } from "@/app/api/account/complete-signup/handler";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { POST as linkEvents } from "@/app/api/atum/link-events/route";
import { POST as authPost } from "@/app/api/auth/[...all]/route";
import { GET as callback } from "@/app/auth/atum/callback/route";
import { GET as decisionGet, POST as decision } from "@/app/auth/atum/decision/route";
import { GET as preview } from "@/app/auth/atum/preview/route";
import { GET as recoveryGet, POST as recovery } from "@/app/auth/atum/recovery/route";
import { GET as availability, POST as start } from "@/app/auth/atum/start/route";
import { GET as statusGet, POST as status } from "@/app/auth/atum/status/route";
import { AtumAccountCard } from "@/components/account/AtumAccountCard";
import { AtumContinue } from "@/components/account/AtumContinue";
import { SignInCard } from "@/components/account/SignInCard";
import { atumIdAvailability, pilotAllowsAtum, setAtumFetchForTest } from "@/lib/atum/config";
import { seal, unseal } from "@/lib/atum/seal";
import { accountStatus } from "@/lib/atum/store";
import { resetBetterAuthForTest, setOtpSenderForTest } from "@/lib/auth/better-auth";
import { closeAllPools } from "@/lib/db/pool";
import { getCopy } from "@/lib/listings/copy";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { middleware } from "@/middleware";
import { runMigrations } from "../scripts/migrate.mjs";

// The app JSX compiles to React.createElement under vitest.
(globalThis as unknown as { React: typeof React }).React = React;

const PG_BINS = [
  process.env.PG17_BIN, process.env.PG_BIN, "/opt/homebrew/opt/postgresql@17/bin", "/usr/local/opt/postgresql@17/bin", "/usr/lib/postgresql/17/bin",
].filter((d): d is string => Boolean(d));
const pgBin = (name: string) => PG_BINS.map((d) => path.join(d, name)).find((p) => existsSync(p)) ?? null;
const PG_AVAILABLE = ["initdb", "pg_ctl", "psql"].every(pgBin);
if (!PG_AVAILABLE && (process.env.CI || process.env.MIRASA_REQUIRE_PG17 === "1")) {
  throw new Error("PostgreSQL 17 binaries are required for the Atum gates.");
}

const freePort = () =>
  new Promise<number>((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
  });

const ORIGIN = "https://mirasa.atumplatform.com";
const PLATFORM = "https://api.atumplatform.com";
const ISSUER = "https://id.atumplatform.com/";
const APP_ID = "023b282d-bb95-499b-8fac-ff041edb9c61";
const VERSION_ID = "5d0f2f0e-6f0a-4a53-9a3e-0c5f4f6f7a10";
const GATE = "founder-gate-token-for-tests-0123456789";
const OFF = { enabled: false, signupEnabled: false, recoveryOnly: false };
const b64 = (bytes: Buffer | string) => Buffer.from(bytes).toString("base64url");
const secret = () => randomBytes(32).toString("base64url");

const op: AtumIdGeneratedKeyPair = await generateClientKeyPair({ kid: "op-1" });
const rp: AtumIdGeneratedKeyPair = await generateClientKeyPair({ kid: "mirasa-1" });
const lifecycle = generateKeyPairSync("ed25519");

const ATUM_ENV: Record<string, string> = {
  ATUM_ID_LOGIN_ENABLED: "true",
  ATUM_ID_SIGNUP_ENABLED: "true",
  ATUM_ID_RECOVERY_ONLY_ENABLED: "false",
  ATUM_ID_FOUNDER_GATE_TOKEN: "",
  ATUM_ID_ISSUER: ISSUER,
  ATUM_ID_CLIENT_ID: "mirasa-web",
  ATUM_ID_APP_ID: APP_ID,
  ATUM_ID_APPROVED_VERSION: VERSION_ID,
  ATUM_ID_JWKS: JSON.stringify({ keys: [op.publicJwk] }),
  ATUM_ID_CLIENT_PRIVATE_KEY_JWK: JSON.stringify(rp.privateJwk),
  ATUM_ID_TRANSACTION_KEY: secret(),
  ATUM_APP_ID: APP_ID,
  ATUM_APP_VERSION_ID: VERSION_ID,
  ATUM_PLATFORM_ISSUER: PLATFORM,
  ATUM_PLATFORM_API_ORIGIN: PLATFORM,
  ATUM_CLAIM_CREATE_CREDENTIAL: "claim-credential-for-tests",
  ATUM_LINK_REF_KEY: "link-ref-key-for-tests-0123456789abcdef",
  ATUM_LIFECYCLE_AUDIENCE: ORIGIN,
  ATUM_LIFECYCLE_TOKEN_CURRENT: "lifecycle-bearer-for-tests-0123456789",
  ATUM_LIFECYCLE_KEY_ID_CURRENT: "lifecycle-1",
  ATUM_LIFECYCLE_PUBLIC_KEY_CURRENT: "",
};
/** Raw 32-byte key, base64url: the last bytes of the SPKI form. */
ATUM_ENV.ATUM_LIFECYCLE_PUBLIC_KEY_CURRENT = b64(lifecycle.publicKey.export({ type: "spki", format: "der" }).subarray(-32));

// ---------------------------------------------------------------------------
// A fake Atum
// ---------------------------------------------------------------------------
interface Identity { sub: string; installation: string; state: "never_linked" | "linked" | "unlinked"; epoch: number }
interface Claim { id: string; token: string; refHash: string; attempt: string | null; identity?: Identity }

const identity = (): Identity => ({ sub: `ps_${secret()}`, installation: randomUUID(), state: "never_linked", epoch: 0 });

const atum = {
  /** Who approves the next authorization, by `code`. */
  codes: new Map<string, { identity: Identity; nonce: string; challenge: string }>(),
  tokens: new Map<string, { identity: Identity; attempt: string | null }>(),
  claims: [] as Claim[],
  completeError: null as { status: number; error: string } | null,
  claimStatus: "open" as string,
};

function idToken(who: Identity, nonce: string, attempt: string | null): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    iss: ISSUER, aud: "mirasa-web", sub: who.sub, iat: now, exp: now + 300, nonce, atum_installation_id: who.installation,
    atum_link_state: who.state, atum_link_epoch: who.epoch, ...(attempt ? { atum_link_attempt: attempt } : {}),
  };
  const input = `${b64(JSON.stringify({ alg: "ES256", kid: op.kid }))}.${b64(JSON.stringify(payload))}`;
  const key = createPrivateKey({ key: op.privateJwk as never, format: "jwk" });
  return `${input}.${b64(sign("sha256", Buffer.from(input), { key, dsaEncoding: "ieee-p1363" }))}`;
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = String(input);
  const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
  if (url === `${PLATFORM}/api/platform/identity/claims`) {
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBe("Bearer claim-credential-for-tests");
    const body = JSON.parse(String(init?.body)) as Record<string, string>;
    expect(body.return_uri).toBe(`${ORIGIN}/account`);
    const claim: Claim = { id: randomUUID(), token: secret(), refHash: body.external_account_ref_hash!, attempt: body.link_attempt ?? null };
    atum.claims.push(claim);
    return reply({
      profile: body.profile, claim_id: claim.id, claim_token: claim.token, status: "pending",
      expires_at: new Date(Date.now() + 300_000).toISOString(), redemption_uri: `${PLATFORM}/link/claim`,
    }, 201);
  }
  const form = new URLSearchParams(String(init?.body));
  if (url === `${ISSUER}token`) {
    const grant = atum.codes.get(form.get("code")!)!;
    atum.codes.delete(form.get("code")!);
    expect(createHash("sha256").update(form.get("code_verifier")!).digest("base64url")).toBe(grant.challenge);
    const accessToken = secret();
    const attempt = grant.identity.state === "never_linked" ? secret() : null;
    atum.tokens.set(accessToken, { identity: grant.identity, attempt });
    return reply({ access_token: accessToken, token_type: "Bearer", expires_in: 300, id_token: idToken(grant.identity, grant.nonce, attempt), scope: "openid" });
  }
  if (url === `${ISSUER}link/complete`) {
    if (atum.completeError) return reply({ error: atum.completeError.error }, atum.completeError.status);
    const grant = atum.tokens.get(new Headers(init?.headers).get("authorization")!.slice(7))!;
    const claim = atum.claims.find((c) => c.id === form.get("claim_id"))!;
    expect(claim.token).toBe(form.get("claim_token"));
    expect(claim.attempt).toBe(grant.attempt);
    claim.identity = grant.identity;
    return reply({ claim_id: claim.id, installation_id: grant.identity.installation, link_epoch: 1 });
  }
  if (url === `${ISSUER}link/status`) {
    const claim = atum.claims.find((c) => c.id === form.get("claim_id"))!;
    expect(claim.attempt).toBe(form.get("link_attempt"));
    return reply({ claim_id: claim.id, status: atum.claimStatus,
      ...(atum.claimStatus === "committed" ? { installation_id: claim.identity!.installation, link_epoch: 1 } : {}) });
  }
  throw new Error(`unexpected request to ${url}`);
};

type EventPatch = { issuer?: string; appId?: string; version?: string; audience?: string; key?: typeof lifecycle.privateKey; bearer?: string | null; eventId?: string; sub?: string; refHash?: string; occurredAt?: string };

function lifecycleRequest(type: "claim.redeemed" | "link.unlinked", claim: Claim, epoch: number, patch: EventPatch = {}): Request {
  const who = claim.identity!;
  const now = Date.now();
  const at = new Date(now).toISOString();
  const eventId = patch.eventId ?? randomUUID();
  const version = patch.version ?? VERSION_ID;
  const common = { installation_id: who.installation, pairwise_subject: patch.sub ?? who.sub, external_account_ref_hash: patch.refHash ?? claim.refHash, link_epoch: epoch };
  const payload = JSON.stringify({
    profile: "atum.app-lifecycle/2", issuer: patch.issuer ?? PLATFORM, audience: patch.audience ?? ORIGIN, purpose: "app_lifecycle", operation: type,
    app_id: patch.appId ?? APP_ID, app_version_id: version, protocol_version: 0, key_id: "lifecycle-1", issued_at: at, expires_at: new Date(now + 60_000).toISOString(),
    event: {
      profile: type === "claim.redeemed" ? "atum.claims/1" : "atum.link/1", event_id: eventId, type, occurred_at: patch.occurredAt ?? at, app_id: patch.appId ?? APP_ID, app_version_id: version,
      data: type === "claim.redeemed"
        ? { claim_id: claim.id, ...common }
        : { ...common, reason: "member_disconnected", assertions_revoked_at: at, data_disposition: "app_retains" },
    },
  });
  const signature = sign(null, Buffer.from(lifecycleV2SigningInput(payload)), patch.key ?? lifecycle.privateKey);
  const bearer = patch.bearer === undefined ? ATUM_ENV.ATUM_LIFECYCLE_TOKEN_CURRENT : patch.bearer;
  return new Request(`${ORIGIN}/api/atum/link-events`, {
    method: "POST",
    headers: { "content-type": "application/json", "atum-protocol-version": "0", ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) },
    body: JSON.stringify({ profile: "atum.app-lifecycle/2", event_id: eventId, key_id: "lifecycle-1", signature: b64(signature), payload_base64url: b64(payload) }),
  });
}

/** Atum tells Mirasa, and remembers the new state of the identity. */
async function deliver(type: "claim.redeemed" | "link.unlinked", claim: Claim, epoch: number, patch: EventPatch = {}) {
  const res = await linkEvents(lifecycleRequest(type, claim, epoch, patch));
  if (res.ok) Object.assign(claim.identity!, { state: type === "claim.redeemed" ? "linked" : "unlinked", epoch });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

// ---------------------------------------------------------------------------
// A browser
// ---------------------------------------------------------------------------
let ipSeq = 1;
class Browser {
  readonly jar = new Map<string, string>();
  readonly ip = `198.51.${Math.floor(ipSeq / 250)}.${(ipSeq++ % 250) + 1}`;

  get cookie() { return [...this.jar].map(([k, v]) => `${k}=${v}`).join("; "); }

  take(res: Response): Response {
    for (const line of res.headers.getSetCookie()) {
      const [pair, ...attributes] = line.split(";").map((part) => part.trim());
      const at = pair!.indexOf("=");
      const name = pair!.slice(0, at);
      if (name.startsWith("__Host-")) {
        expect(attributes).toEqual(expect.arrayContaining(["Path=/", "HttpOnly", "Secure", "SameSite=Lax"]));
        expect(line).not.toMatch(/domain=/i);
      }
      if (/max-age=0/i.test(line) || at === pair!.length - 1) this.jar.delete(name);
      else this.jar.set(name, pair!.slice(at + 1));
    }
    return res;
  }

  request(route: string, init: RequestInit = {}): Request {
    return new Request(`${ORIGIN}${route}`, { ...init, headers: { cookie: this.cookie, "x-forwarded-for": this.ip, ...(init.headers as Record<string, string>) } });
  }

  async post(handler: (r: Request) => Promise<Response>, body: Record<string, unknown> = {}) {
    const res = this.take(await handler(this.request("/auth/atum/x", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) })));
    return (await res.json()) as { state?: string; url?: string; code?: string; signup?: boolean; codes?: string[]; error?: string };
  }

  /** Taps the button and comes back from Atum as `who`. */
  async goThroughAtum(who: Identity, body: Record<string, unknown> = { intent: "login" }): Promise<string> {
    const step = await this.post(start, body);
    expect(step.state).toBe("go");
    const res = this.take(await callback(this.approve(step.url!, who)));
    expect(res.status).toBe(303);
    return res.headers.get("location")!;
  }

  approve(authorizationUrl: string, who: Identity): Request {
    const url = new URL(authorizationUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`${ISSUER}authorize`);
    expect(url.searchParams.get("redirect_uri")).toBe(`${ORIGIN}/auth/atum/callback`);
    const code = secret();
    atum.codes.set(code, { identity: who, nonce: url.searchParams.get("nonce")!, challenge: url.searchParams.get("code_challenge")! });
    return this.navigate({ code, state: url.searchParams.get("state")!, iss: ISSUER });
  }

  navigate(params: Record<string, string>): Request {
    return this.request(`/auth/atum/callback?${new URLSearchParams(params)}`, { headers: { "sec-fetch-mode": "navigate", "sec-fetch-dest": "document" } });
  }

  async emailSignIn(email = `p-${randomUUID().slice(0, 8)}@example.com`): Promise<string> {
    let otp = "";
    setOtpSenderForTest(async (p) => { otp = p.otp; });
    const post = (route: string, body: unknown) =>
      authPost(this.request(`/api/auth/${route}`, { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) }));
    expect((await post("email-otp/send-verification-otp", { email, type: "sign-in" })).status).toBe(200);
    expect(this.take(await post("sign-in/email-otp", { email, otp })).status).toBe(200);
    expect(await this.completeSignup()).toMatchObject({ ok: true });
    return email;
  }

  async completeSignup() {
    const res = await handleCompleteSignupPost(
      this.request("/api/account/complete-signup", { method: "POST", headers: { origin: ORIGIN }, body: JSON.stringify({ locale: "vi" }) }),
      { rateLimitExecutor: createInMemoryRateLimitExecutor(), rateLimitSecret: "rate-limit-secret-for-tests" },
    );
    return (await res.json()) as Record<string, unknown>;
  }

  session() { return resolveAuthSessionFromHeaders(new Headers({ cookie: this.cookie })); }
  async accountStatus() {
    const session = await this.session();
    return session && accountStatus(session.sessionToken);
  }
}

const savedEnv = { ...process.env };
function setEnv(patch: Record<string, string> = {}) {
  Object.assign(process.env, { MIRASA_ENV: "development", APP_ORIGIN: ORIGIN, BETTER_AUTH_URL: ORIGIN, MIRASA_PILOT_OWNER_ONLY: "0", PILOT_OWNER_EMAILS: "founder@mirasa.test" }, ATUM_ENV, patch);
}

// ---------------------------------------------------------------------------
// Without a database
// ---------------------------------------------------------------------------
describe("Atum configuration, founder gate and copy", () => {
  beforeEach(() => setEnv());
  afterAll(() => { process.env = { ...savedEnv }; });

  const probe = async (cookie = "") => {
    const res = availability(new Request(`${ORIGIN}/auth/atum/start`, { headers: { cookie } }));
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toContain("no-store");
    expect(res.headers.getSetCookie()).toEqual([]);
    return (await res.json()) as unknown;
  };

  it("is on only when every setting agrees", () => {
    expect(atumIdAvailability(null)).toEqual({ enabled: true, signupEnabled: true, recoveryOnly: false });
    for (const [name, bad] of [
      ["ATUM_ID_LOGIN_ENABLED", "1"], ["ATUM_ID_ISSUER", "https://id.example.com/"], ["ATUM_ID_APP_ID", randomUUID()],
      ["ATUM_ID_APPROVED_VERSION", randomUUID()], ["ATUM_ID_JWKS", "{}"], ["ATUM_ID_CLIENT_PRIVATE_KEY_JWK", "{"], ["ATUM_ID_TRANSACTION_KEY", "short"],
      ["ATUM_LIFECYCLE_TOKEN_CURRENT", ""], ["ATUM_LIFECYCLE_AUDIENCE", "https://other.example"], ["ATUM_CLAIM_CREATE_CREDENTIAL", ""], ["ATUM_LINK_REF_KEY", "short"],
      ["ATUM_LIFECYCLE_PUBLIC_KEY_CURRENT", "malformed"],
    ] as const) {
      setEnv({ [name]: bad });
      expect(atumIdAvailability(null), name).toEqual(OFF);
    }
    setEnv({ ATUM_ID_SIGNUP_ENABLED: "false" });
    expect(atumIdAvailability(null)).toEqual({ enabled: true, signupEnabled: false, recoveryOnly: false });
    setEnv({ ATUM_ID_LOGIN_ENABLED: "false", ATUM_ID_RECOVERY_ONLY_ENABLED: "true" });
    expect(atumIdAvailability(null)).toEqual({ ...OFF, recoveryOnly: true });
  });

  it("shows the public nothing while the founder gate is set", async () => {
    setEnv({ ATUM_ID_FOUNDER_GATE_TOKEN: GATE });
    expect(await probe()).toEqual(OFF);
    expect(await probe(`__Host-atum-id-preview=${GATE}x`)).toEqual(OFF);
    // Two cookies of the same name are not a choice we make.
    expect(await probe(`__Host-atum-id-preview=${GATE}; __Host-atum-id-preview=${GATE}`)).toEqual(OFF);
    const visitor = new Browser();
    const post = { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: "{}" };
    for (const handler of [start, status, decision, recovery]) expect((await handler(visitor.request("/auth/atum/x", post))).status).toBe(404);
    expect((await callback(visitor.navigate({ code: "x", state: secret(), iss: ISSUER }))).status).toBe(404);
    for (const handler of [statusGet, decisionGet, recoveryGet]) expect(handler().status).toBe(404);
    for (const query of ["", "?clear=1", "?token=wrong", `?token=${GATE}x`]) expect(preview(visitor.request(`/auth/atum/preview${query}`)).status).toBe(404);
    for (const [method, route] of [["OPTIONS", "status"], ["HEAD", "start"], ["POST", "preview"], ["POST", "callback"], ["GET", "start/"]]) {
      expect((await middleware(new NextRequest(`${ORIGIN}/auth/atum/${route}`, { method }))).status).toBe(404);
    }
  });

  it("opens one browser with the founder link and closes it again", async () => {
    setEnv({ ATUM_ID_FOUNDER_GATE_TOKEN: GATE });
    const founder = new Browser();
    const opened = founder.take(preview(founder.request(`/auth/atum/preview?token=${GATE}`)));
    expect([opened.status, opened.headers.get("location"), opened.headers.get("referrer-policy")]).toEqual([303, "/signin", "no-referrer"]);
    expect(await probe(founder.cookie)).toEqual({ enabled: true, signupEnabled: true, recoveryOnly: false });
    founder.take(preview(founder.request("/auth/atum/preview?clear=1")));
    expect(await probe(founder.cookie)).toEqual(OFF);

    // Too short to be a secret: closed for everyone, including whoever knows it.
    setEnv({ ATUM_ID_FOUNDER_GATE_TOKEN: "short" });
    expect(await probe("__Host-atum-id-preview=short")).toEqual(OFF);
    expect(preview(founder.request("/auth/atum/preview?token=short")).status).toBe(404);
    setEnv();
    expect(preview(founder.request(`/auth/atum/preview?token=${GATE}`)).status).toBe(404);
  });

  it("respects the invited-only pilot, where an open founder gate is the invitation", () => {
    setEnv({ MIRASA_PILOT_OWNER_ONLY: "1" });
    expect([pilotAllowsAtum(null), pilotAllowsAtum("stranger@example.com"), pilotAllowsAtum("founder@mirasa.test")]).toEqual([false, false, true]);
    expect(atumIdAvailability(null)).toMatchObject({ enabled: true, signupEnabled: false });
    setEnv({ MIRASA_PILOT_OWNER_ONLY: "1", ATUM_ID_FOUNDER_GATE_TOKEN: GATE });
    expect(atumIdAvailability(GATE)).toMatchObject({ enabled: true, signupEnabled: true });
  });

  it("binds sealed secrets to their row", () => {
    const key = randomBytes(32);
    const sealed = seal(key, "continuation:a", { accessToken: "secret-value" });
    expect(sealed.toString("latin1")).not.toContain("secret-value");
    expect(unseal(key, "continuation:a", sealed)).toEqual({ accessToken: "secret-value" });
    expect(() => unseal(key, "continuation:b", sealed)).toThrow();
  });

  it("never lets the server-only SDK near a client component", () => {
    const src = path.resolve(__dirname, "../src");
    const files = (readdirSync(src, { recursive: true }) as string[]).filter((f) => /\.tsx?$/.test(f));
    const users = files.filter((f) => readFileSync(path.join(src, f), "utf8").includes("@anka-ventures/expert-atum-id"));
    expect(users.sort()).toEqual(["lib/atum/config.ts", "lib/atum/flow.ts", "lib/atum/lifecycle.ts"]);
    for (const file of files) {
      const text = readFileSync(path.join(src, file), "utf8");
      if (/^"use client"/m.test(text)) expect(text, file).not.toMatch(/^import (?!type ).*@\/lib\/atum\//m);
    }
  });

  it("renders the button, the one question and the account card from locked copy", () => {
    for (const locale of ["vi", "en"] as const) {
      const all = getCopy(locale);
      const copy = all.auth_account.atum;
      const card = (atum: Parameters<typeof SignInCard>[0]["atum"]) => renderToStaticMarkup(React.createElement(SignInCard, {
        locale, next: "/account", googleEnabled: true, atum, turnstileSiteKey: "", turnstileAction: "x", alreadySignedIn: false, boundReferralCode: null,
        captureReferralCode: null, providerError: false, subtitle: "", inviteOnly: false, legal: { privacy: "/privacy", terms: "/terms" },
        copy: { signin: all.auth_account.signin, common: all.common, turnstileLoading: "" },
      }));
      expect(card({ enabled: true, recoveryOnly: false, connect: false, copy })).toContain(copy.cta);
      expect(card({ enabled: false, recoveryOnly: false, connect: false, copy })).not.toContain("atum");
      expect(card({ enabled: true, recoveryOnly: false, connect: false, copy })).toContain("signin-atum-recovery");
      // Already on the way back to Atum: a second Atum button would start over.
      expect(card({ enabled: true, recoveryOnly: false, connect: true, copy })).not.toContain("signin-atum");

      const account = (linked: boolean, atum_only = false) =>
        renderToStaticMarkup(React.createElement(AtumAccountCard, { locale, status: { linked, atum_only, recovery_codes: 0 }, copy }));
      expect(account(false)).toContain(copy.connect_cta);
      expect(account(true)).toContain(copy.linked_label);
      expect(account(true)).not.toContain(copy.connect_cta);
      expect(account(true)).not.toContain(copy.codes_create_cta);
      expect(account(true, true)).toContain(copy.codes_create_cta);

      const stopped = renderToStaticMarkup(React.createElement(AtumContinue, {
        locale, next: "/account", initialMessage: "expired", recover: false, signedIn: false, loginEnabled: true, consentNotice: "", copy,
      }));
      expect(stopped).toContain(copy.messages.expired.title);
      expect(stopped).toContain(copy.retry_cta);
    }
    const vi = getCopy("vi").auth_account.atum;
    expect([vi.cta, vi.decision_title, vi.existing_cta, vi.create_cta, vi.connect_cta, vi.linked_label]).toEqual([
      "Tiếp tục với Atum", "Bạn đã dùng Mirasa chưa?", "Đã có tài khoản Mirasa", "Tạo tài khoản Mirasa mới", "Kết nối tài khoản Atum", "Đã liên kết",
    ]);
  });
});

// ---------------------------------------------------------------------------
// On PostgreSQL 17
// ---------------------------------------------------------------------------
describe.skipIf(!PG_AVAILABLE)("Atum linking and sign-in on real PG17", () => {
  let rootDir = "";
  let db: Pool;
  const pools: Pool[] = [];
  let url: (user: string) => string;
  const one = async <T extends object>(sql: string, params: unknown[] = []) => (await db.query<T>(sql, params)).rows[0]!;
  const count = async (sql: string, params: unknown[] = []) => (await one<{ n: number }>(`SELECT count(*)::int AS n FROM public.${sql}`, params)).n;
  const accountOf = async (b: Browser) => (await one<{ id: string }>(`SELECT id FROM public.accounts WHERE auth_user_id = $1`, [(await b.session())!.userId])).id;
  const lastClaim = () => atum.claims.at(-1)!;

  beforeAll(async () => {
    rootDir = mkdtempSync(path.join(os.tmpdir(), "mirasa-pg17-atum-"));
    const dataDir = path.join(rootDir, "pgdata");
    const sock = path.join(rootDir, "sock");
    mkdirSync(sock, { mode: 0o700 });
    const port = await freePort();
    execFileSync(pgBin("initdb")!, ["-D", dataDir, "-U", "mirasa_super", "--encoding=UTF8", "--locale=C", "--auth=trust"], { stdio: "pipe" });
    writeFileSync(path.join(dataDir, "postgresql.auto.conf"),
      `listen_addresses = '127.0.0.1'\nport = ${port}\nunix_socket_directories = '${sock}'\nfsync = off\nsynchronous_commit = off\nfull_page_writes = off\n`);
    execFileSync(pgBin("pg_ctl")!, ["-D", dataDir, "-l", path.join(rootDir, "pg.log"), "-w", "start"], { stdio: "pipe" });
    const psql = (name: string, sql: string) =>
      execFileSync(pgBin("psql")!, ["-h", "127.0.0.1", "-p", String(port), "-U", "mirasa_super", "-d", name, "-v", "ON_ERROR_STOP=1", "-c", sql], { stdio: "pipe" });
    psql("postgres", `CREATE ROLE mirasa_owner NOLOGIN; CREATE ROLE mirasa_migrate LOGIN IN ROLE mirasa_owner;
      CREATE ROLE mirasa_app LOGIN; CREATE ROLE mirasa_ops LOGIN; CREATE ROLE mirasa_auth LOGIN;`);
    psql("postgres", "CREATE DATABASE mirasa OWNER mirasa_owner");
    psql("mirasa", "CREATE EXTENSION pgcrypto; CREATE EXTENSION citext; REVOKE CREATE ON SCHEMA public FROM PUBLIC; ALTER SCHEMA public OWNER TO mirasa_owner;");
    url = (user) => `postgresql://${user}@127.0.0.1:${port}/mirasa`;
    await runMigrations({ databaseUrl: url("mirasa_migrate"), dir: path.resolve(__dirname, "../database/migrations"), logger: { log: () => undefined } });
    db = new Pool({ connectionString: url("mirasa_super"), max: 4 });
    pools.push(db);
    for (const key of ["TURNSTILE_SECRET_KEY", "GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "RESEND_API_KEY"]) delete process.env[key];
  }, 120_000);

  beforeEach(() => {
    setEnv({
      DATABASE_URL: url("mirasa_app"), AUTH_DATABASE_URL: url("mirasa_auth"), OPS_DATABASE_URL: url("must_not_be_used"),
      BETTER_AUTH_SECRET: "atum-test-better-auth-secret-32chars-min", IDENTITY_PEPPER: "atum-test-identity-pepper-0123456789",
    });
    resetBetterAuthForTest();
    setAtumFetchForTest(fakeFetch);
    Object.assign(atum, { completeError: null, claimStatus: "open" });
  });

  afterAll(async () => {
    setAtumFetchForTest(undefined);
    resetBetterAuthForTest();
    await closeAllPools();
    await Promise.allSettled(pools.map((p) => p.end()));
    process.env = { ...savedEnv };
    try {
      execFileSync(pgBin("pg_ctl")!, ["-D", path.join(rootDir, "pgdata"), "-m", "immediate", "stop"], { stdio: "pipe" });
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  /** A person with an email account that is connected to Atum. */
  async function connected(): Promise<{ browser: Browser; who: Identity; claim: Claim; email: string }> {
    const browser = new Browser();
    const email = await browser.emailSignIn();
    const who = identity();
    expect(await browser.goThroughAtum(who, { intent: "link", next: "/account" })).toBe("/signin/atum");
    expect((await browser.post(status)).state).toBe("connect");
    expect((await browser.post(decision, { action: "connect" })).state).toBe("pending");
    const claim = lastClaim();
    expect((await deliver("claim.redeemed", claim, 1)).body.outcome).toBe("applied");
    expect(await browser.post(status)).toEqual({ state: "go", url: "/account" });
    return { browser, who, claim, email };
  }

  /** A person whose Mirasa account Atum created. */
  async function created(): Promise<{ browser: Browser; who: Identity; claim: Claim }> {
    const browser = new Browser();
    const who = identity();
    await browser.goThroughAtum(who);
    expect(await browser.post(status)).toEqual({ state: "choose", signup: true });
    expect((await browser.post(decision, { action: "create" })).state).toBe("pending");
    const claim = lastClaim();
    await deliver("claim.redeemed", claim, 1);
    expect(await browser.post(status)).toEqual({ state: "go", url: "/signin?complete=1&next=%2Faccount" });
    return { browser, who, claim };
  }

  it("can reapply 022 as the migration role after a partial run and on a populated schema", async () => {
    const { browser } = await connected();
    const sql = readFileSync(path.resolve(__dirname, "../database/migrations/022_atum_id_and_lifecycle.sql"), "utf8");
    const migrate = new Pool({ connectionString: url("mirasa_migrate"), max: 1 });
    pools.push(migrate);
    await migrate.query("ALTER TABLE public.accounts DROP CONSTRAINT accounts_verified_via_check");
    await migrate.query(sql);
    await migrate.query(sql);
    expect((await browser.accountStatus())!.linked).toBe(true);
  });

  it("gives no runtime role a table, and only mirasa_auth the functions", async () => {
    const tables = ["atum_account_links", "atum_lifecycle_events", "atum_id_transactions", "atum_id_continuations", "atum_id_pending_claims", "atum_id_recovery_codes", "atum_id_session_lineage"];
    for (const role of ["mirasa_app", "mirasa_ops", "mirasa_auth"]) {
      const pool = new Pool({ connectionString: url(role), max: 1 });
      pools.push(pool);
      for (const table of tables) {
        await expect(pool.query(`SELECT 1 FROM public.${table}`), `${role} ${table}`).rejects.toMatchObject({ code: "42501" });
        await expect(pool.query(`DELETE FROM public.${table}`), `${role} ${table}`).rejects.toMatchObject({ code: "42501" });
      }
      if (role !== "mirasa_auth") {
        await expect(pool.query(`SELECT * FROM public.atum_id_account_status('x')`)).rejects.toMatchObject({ code: "42501" });
        await expect(pool.query(`SELECT * FROM public.atum_lifecycle_apply(NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`)).rejects.toMatchObject({ code: "42501" });
      }
    }
  });

  describe("signed lifecycle events", () => {
    it("refuses a bad bearer, signature, audience, version or an unset key before touching data", async () => {
      const { claim } = await connected();
      const before = await count("atum_lifecycle_events");
      const other = generateKeyPairSync("ed25519").privateKey;
      for (const [patch, expected] of [
        [{ bearer: null }, 401], [{ bearer: "wrong" }, 401], [{ key: other }, 401], [{ audience: "https://other.example" }, 403], [{ version: randomUUID() }, 403],
        [{ issuer: "https://other.example" }, 403], [{ appId: randomUUID() }, 403],
      ] as const) {
        const { status: code } = await deliver("link.unlinked", claim, 1, patch);
        expect(code, JSON.stringify(Object.keys(patch))).toBe(expected);
      }
      for (const name of ["ATUM_LIFECYCLE_PUBLIC_KEY_CURRENT", "ATUM_LIFECYCLE_TOKEN_CURRENT", "ATUM_LIFECYCLE_AUDIENCE", "ATUM_PLATFORM_ISSUER"]) {
        const value = process.env[name];
        process.env[name] = "";
        expect((await linkEvents(lifecycleRequest("link.unlinked", claim, 1))).status, name).toBeGreaterThanOrEqual(400);
        process.env[name] = value;
      }
      expect(await count("atum_lifecycle_events")).toBe(before);
      expect(await count("atum_account_links WHERE subject_id = $1 AND status = 'linked'", [claim.identity!.sub])).toBe(1);
    });

    it("refuses previous-only credentials even during rotation", async () => {
      const { claim } = await connected();
      for (const slot of ["PUBLIC_KEY", "KEY_ID"]) {
        process.env[`ATUM_LIFECYCLE_${slot}_PREVIOUS`] = process.env[`ATUM_LIFECYCLE_${slot}_CURRENT`];
        process.env[`ATUM_LIFECYCLE_${slot}_CURRENT`] = "";
      }
      try {
        expect((await deliver("link.unlinked", claim, 1)).status).toBe(503);
      } finally {
        delete process.env.ATUM_LIFECYCLE_PUBLIC_KEY_PREVIOUS;
        delete process.env.ATUM_LIFECYCLE_KEY_ID_PREVIOUS;
      }
    });

    it("applies an event once, and refuses the same ID with other content", async () => {
      const { claim } = await connected();
      const eventId = randomUUID();
      const occurredAt = new Date().toISOString();
      const request = lifecycleRequest("link.unlinked", claim, 1, { eventId, occurredAt });
      const replay = request.clone();
      expect(await (await linkEvents(request)).json()).toEqual({ event_id: eventId, outcome: "applied" });
      expect(await (await linkEvents(replay)).json()).toEqual({ event_id: eventId, outcome: "replayed" });
      expect((await deliver("link.unlinked", claim, 2, { eventId })).status).toBe(503);
    });

    it("never lets a late or older redemption reopen a link, and links nothing it did not ask for", async () => {
      const { claim } = await connected();
      expect((await deliver("link.unlinked", claim, 1)).body.outcome).toBe("applied");
      expect((await deliver("claim.redeemed", claim, 1)).body.outcome).toBe("replayed");
      expect(await count("atum_account_links WHERE subject_id = $1 AND status = 'linked'", [claim.identity!.sub])).toBe(0);

      const invented: Claim = { id: randomUUID(), token: secret(), refHash: claim.refHash, attempt: null, identity: identity() };
      expect((await deliver("claim.redeemed", invented, 1)).status).toBe(503);
      // A claim bound to one Atum identity cannot be redeemed by another.
      const browser = new Browser();
      await browser.emailSignIn();
      await browser.goThroughAtum(identity(), { intent: "link" });
      await browser.post(decision, { action: "connect" });
      expect((await deliver("claim.redeemed", lastClaim(), 1, { sub: `ps_${secret()}` })).status).toBe(503);
      expect((await deliver("claim.redeemed", lastClaim(), 1, { refHash: secret() })).status).toBe(503);
      expect((await browser.accountStatus())!.linked).toBe(false);
    });

    it("keeps an unlink that overtook its redemption", async () => {
      const browser = new Browser();
      await browser.emailSignIn();
      await browser.goThroughAtum(identity(), { intent: "link" });
      await browser.post(decision, { action: "connect" });
      expect((await deliver("link.unlinked", lastClaim(), 1)).body.outcome).toBe("applied");
      expect((await deliver("claim.redeemed", lastClaim(), 1)).body.outcome).toBe("replayed");
      expect((await browser.accountStatus())!.linked).toBe(false);
    });

    it("on unlink revokes the Atum sessions and no other", async () => {
      const { browser: emailBrowser, who, claim, email } = await connected();
      const atumBrowser = new Browser();
      await atumBrowser.goThroughAtum(who);
      expect(await atumBrowser.post(status)).toEqual({ state: "go", url: "/account" });
      const secondEmail = new Browser();
      await secondEmail.emailSignIn(email);
      expect((await atumBrowser.session())!.userId).toBe((await emailBrowser.session())!.userId);

      await deliver("link.unlinked", claim, 1);
      expect(await atumBrowser.session()).toBeNull();
      expect(await emailBrowser.session()).not.toBeNull();
      expect(await secondEmail.session()).not.toBeNull();
      expect(await one("SELECT outcome, sessions_revoked FROM public.atum_lifecycle_events WHERE event_type = 'link.unlinked' ORDER BY received_at DESC LIMIT 1"))
        .toEqual({ outcome: "applied", sessions_revoked: 1 });
    });
  });

  describe("connecting an existing account", () => {
    it("rejects competing signed claims in both directions without replacing a live link", async () => {
      const who = identity();
      const a = new Browser();
      const b = new Browser();
      await a.emailSignIn();
      await b.emailSignIn();
      const claimFor = async (browser: Browser, person: Identity) => {
        await browser.goThroughAtum(person, { intent: "link" });
        expect((await browser.post(decision, { action: "connect" })).state).toBe("pending");
        return lastClaim();
      };
      const first = await claimFor(a, who);
      const otherAccount = await claimFor(b, who);
      const otherIdentity = await claimFor(a, identity());
      expect((await deliver("claim.redeemed", first, 1)).status).toBe(200);
      expect((await deliver("claim.redeemed", otherAccount, 1)).status).toBe(503);
      expect((await deliver("claim.redeemed", otherIdentity, 1)).status).toBe(503);
      expect((await b.accountStatus())!.linked).toBe(false);
      expect(await one("SELECT subject_id FROM public.atum_account_links WHERE account_id = $1 AND status = 'linked'", [await accountOf(a)]))
        .toEqual({ subject_id: who.sub });
    });

    it("connects from /account in one trip and never stores a secret", async () => {
      const { browser, claim } = await connected();
      expect(await browser.accountStatus()).toMatchObject({ linked: true, atum_only: false });
      // The session it had is untouched: unlinking must not sign this person out.
      expect(await count("atum_id_session_lineage x JOIN public.ba_session s ON s.id = x.session_id WHERE s.user_id = $1", [(await browser.session())!.userId])).toBe(0);
      const stored = JSON.stringify((await db.query("SELECT to_jsonb(p) AS p FROM public.atum_id_pending_claims p WHERE claim_id = $1", [claim.id])).rows);
      expect(stored).not.toContain(claim.token);
      expect(stored).not.toContain(claim.attempt!);
      expect(claim.refHash).not.toContain(await accountOf(browser));
      expect((await browser.post(start, { intent: "link" }))).toEqual({ state: "message", code: "account_already_linked" });
    });

    it("hands a logged-out person to the normal sign-in and connects after it", async () => {
      const browser = new Browser();
      const who = identity();
      expect(await browser.goThroughAtum(who, { intent: "login", next: "/create", locale: "en" })).toBe("/signin/atum?lang=en");
      expect((await browser.post(status)).state).toBe("choose");
      expect((await browser.post(decision, { action: "existing" })).state).toBe("sign_in");
      expect([browser.jar.has("__Host-atum-id-link"), browser.jar.has("__Host-atum-id-flow")]).toEqual([true, false]);
      // Nothing happens until somebody signed in here.
      expect((await browser.post(status)).state).toBe("sign_in");
      expect((await browser.post(decision, { action: "connect" })).state).toBe("sign_in");

      await browser.emailSignIn();
      expect((await browser.post(status)).state).toBe("connect");
      expect((await browser.post(decision, { action: "connect" })).state).toBe("pending");
      expect((await browser.post(status)).state).toBe("pending");
      await deliver("claim.redeemed", lastClaim(), 1);
      expect(await browser.post(status)).toEqual({ state: "go", url: "/create?lang=en" });
      expect([...browser.jar.keys()].filter((name) => name.includes("atum"))).toEqual([]);
      expect((await browser.accountStatus())!.linked).toBe(true);
    });

    it("asks Atum again when the sign-in took longer than its access token", async () => {
      const browser = new Browser();
      await browser.goThroughAtum(identity(), { intent: "login", next: "/create" });
      await browser.post(decision, { action: "existing" });
      await browser.emailSignIn();
      await db.query("UPDATE public.atum_id_continuations SET token_expires_at = now() - interval '1 second' WHERE status = 'open'");
      const restart = { state: "restart", intent: "link", next: "/create" };
      expect(await browser.post(status)).toEqual(restart);
      expect(await browser.post(decision, { action: "connect" })).toEqual(restart);
    });

    it("refuses cleanly when either side is already connected elsewhere", async () => {
      const first = await connected();
      const claims = atum.claims.length;

      // This Mirasa account already has another Atum account.
      const other = new Browser();
      await other.goThroughAtum(identity());
      await other.post(decision, { action: "existing" });
      await other.emailSignIn(first.email);
      expect(await other.post(decision, { action: "connect" })).toEqual({ state: "message", code: "account_already_linked" });
      expect(await other.post(status)).toEqual({ state: "message", code: "account_already_linked" });

      // This Atum account already has another Mirasa account.
      const stranger = new Browser();
      await stranger.emailSignIn();
      await stranger.goThroughAtum(first.who, { intent: "link" });
      expect(await stranger.post(status)).toEqual({ state: "message", code: "atum_already_linked" });

      expect(atum.claims.length).toBe(claims);
      expect(await one("SELECT account_id, subject_id FROM public.atum_account_links WHERE subject_id = $1", [first.who.sub]))
        .toEqual({ account_id: await accountOf(first.browser), subject_id: first.who.sub });
      expect((await stranger.accountStatus())!.linked).toBe(false);
    });

    it("does not connect an account other than the one that started", async () => {
      const browser = new Browser();
      await browser.emailSignIn();
      await browser.goThroughAtum(identity(), { intent: "link" });
      await browser.emailSignIn();
      expect(await browser.post(decision, { action: "connect" })).toEqual({ state: "message", code: "expired" });
    });

    it("reports Atum's refusal, and keeps waiting when the answer was lost", async () => {
      const browser = new Browser();
      await browser.emailSignIn();
      atum.completeError = { status: 409, error: "link_conflict" };
      await browser.goThroughAtum(identity(), { intent: "link" });
      expect(await browser.post(decision, { action: "connect" })).toEqual({ state: "message", code: "atum_already_linked" });

      atum.completeError = { status: 503, error: "temporarily_unavailable" };
      await browser.goThroughAtum(identity(), { intent: "link" });
      expect((await browser.post(decision, { action: "connect" })).state).toBe("pending");
      await db.query("UPDATE public.atum_id_pending_claims SET created_at = now() - interval '10 seconds' WHERE claim_id = $1", [lastClaim().id]);
      expect((await browser.post(status)).state).toBe("pending");
      atum.claimStatus = "fenced";
      expect(await browser.post(status)).toEqual({ state: "message", code: "unavailable" });
    });

    it("reconnects after a disconnect through Atum's own confirmation page", async () => {
      const { browser, who, claim } = await connected();
      await deliver("link.unlinked", claim, 1);
      const signedOut = new Browser();
      await signedOut.goThroughAtum(who);
      expect(await signedOut.post(status)).toEqual({ state: "message", code: "unlinked" });
      expect(await signedOut.post(decision, { action: "create" })).toMatchObject({ state: "message", code: "expired" });

      await browser.goThroughAtum(who, { intent: "link" });
      expect((await browser.post(status)).state).toBe("connect");
      const step = await browser.post(decision, { action: "connect" });
      expect(step).toEqual({ state: "go", url: `${PLATFORM}/link/claim#${lastClaim().token}` });
      expect(lastClaim().attempt).toBeNull();
      lastClaim().identity = who;
      expect((await deliver("claim.redeemed", lastClaim(), 2)).body.outcome).toBe("applied");
      expect((await browser.accountStatus())!.linked).toBe(true);
    });
  });

  describe("signing in with Atum", () => {
    it("opens a normal Better Auth session with its lineage", async () => {
      const { who, browser: original } = await connected();
      const browser = new Browser();
      await browser.goThroughAtum(who, { intent: "login", next: "/create" });
      expect(await browser.session()).toBeNull();
      expect(await browser.post(status)).toEqual({ state: "go", url: "/create" });
      const session = await browser.session();
      expect(session!.userId).toBe((await original.session())!.userId);
      expect(browser.jar.has("__Secure-mirasa.session_token")).toBe(true);
      expect(await count("atum_id_session_lineage x JOIN public.ba_session s ON s.id = x.session_id WHERE s.token = $1 AND x.method = 'atum-id/1'", [session!.sessionToken])).toBe(1);
      // The identity is spent: nobody can open a second session with it.
      expect((await browser.post(status)).state).toBe("message");
    });

    it("waits for the signed event at the epoch Atum named", async () => {
      const { who } = await connected();
      const browser = new Browser();
      await browser.goThroughAtum({ ...who, epoch: 2 });
      expect((await browser.post(status)).state).toBe("pending");
      expect(await browser.session()).toBeNull();
    });

    it("refuses a suspended account and, in the pilot, an account that is not invited", async () => {
      const { who, browser } = await connected();
      const accountId = await accountOf(browser);
      const attempt = async () => {
        const fresh = new Browser();
        await fresh.goThroughAtum(who);
        const step = await fresh.post(status);
        expect(await fresh.session()).toBeNull();
        return step;
      };
      process.env.MIRASA_PILOT_OWNER_ONLY = "1";
      resetBetterAuthForTest();
      expect(await attempt()).toEqual({ state: "message", code: "not_invited" });
      process.env.MIRASA_PILOT_OWNER_ONLY = "0";
      await db.query("UPDATE public.accounts SET status = 'suspended' WHERE id = $1", [accountId]);
      expect(await attempt()).toEqual({ state: "message", code: "not_invited" });
    });

    it("lets the founder through the gate while the pilot is invited-only", async () => {
      Object.assign(process.env, { MIRASA_PILOT_OWNER_ONLY: "1", ATUM_ID_FOUNDER_GATE_TOKEN: GATE });
      resetBetterAuthForTest();
      const browser = new Browser();
      browser.take(preview(browser.request(`/auth/atum/preview?token=${GATE}`)));
      await browser.emailSignIn("founder@mirasa.test");
      const who = identity();
      await browser.goThroughAtum(who, { intent: "link" });
      await browser.post(decision, { action: "connect" });
      await deliver("claim.redeemed", lastClaim(), 1);
      expect((await browser.post(status)).state).toBe("go");
      const again = new Browser();
      again.take(preview(again.request(`/auth/atum/preview?token=${GATE}`)));
      await again.goThroughAtum(who);
      expect((await again.post(status)).state).toBe("go");
      expect((await again.session())!.user.email).toBe("founder@mirasa.test");
    });
  });

  describe("creating an account with Atum", () => {
    it("cannot use a receipt alone, the wrong epoch, or another browser's redemption for the same pending account", async () => {
      const who = identity();
      const first = new Browser();
      const second = new Browser();
      for (const browser of [first, second]) {
        await browser.goThroughAtum(who);
        expect((await browser.post(decision, { action: "create" })).state).toBe("pending");
        expect((await browser.post(status)).state).toBe("pending");
        expect(await browser.session()).toBeNull();
      }
      const claim = lastClaim();
      expect((await deliver("claim.redeemed", claim, 2)).status).toBe(503);
      expect((await second.post(status)).state).toBe("pending");
      expect(await second.session()).toBeNull();
      expect((await deliver("claim.redeemed", claim, 1)).status).toBe(200);
      expect((await first.post(status)).state).toBe("pending");
      expect(await first.session()).toBeNull();
      expect((await second.post(status)).state).toBe("go");
      expect(await second.session()).not.toBeNull();
    });

    it("reconciles a lost receipt with committed status even if the signed event arrived first", async () => {
      const who = identity();
      const browser = new Browser();
      await browser.goThroughAtum(who);
      atum.completeError = { status: 503, error: "temporarily_unavailable" };
      expect((await browser.post(decision, { action: "create" })).state).toBe("pending");
      const claim = lastClaim();
      claim.identity = who;
      expect((await deliver("claim.redeemed", claim, 1)).status).toBe(200);
      await db.query("UPDATE public.atum_id_pending_claims SET created_at = now() - interval '10 seconds' WHERE claim_id = $1", [claim.id]);
      expect((await browser.post(status)).state).toBe("pending");
      expect(await browser.session()).toBeNull();
      atum.claimStatus = "committed";
      expect((await browser.post(status)).state).toBe("pending");
      expect((await browser.post(status)).state).toBe("go");
      expect(await browser.session()).not.toBeNull();
    });

    it("lets an Atum-only founder finish consent and return under the email-only pilot", async () => {
      Object.assign(process.env, { MIRASA_PILOT_OWNER_ONLY: "1", ATUM_ID_FOUNDER_GATE_TOKEN: GATE });
      const who = identity();
      const register = new Browser();
      register.take(preview(register.request(`/auth/atum/preview?token=${GATE}`)));
      await register.goThroughAtum(who);
      expect(await register.post(status)).toEqual({ state: "choose", signup: true });
      expect((await register.post(decision, { action: "create" })).state).toBe("pending");
      await deliver("claim.redeemed", lastClaim(), 1);
      expect(await register.post(status)).toEqual({ state: "go", url: "/signin?complete=1&next=%2Faccount" });
      expect(await register.completeSignup()).toMatchObject({ ok: true });
      const again = new Browser();
      again.take(preview(again.request(`/auth/atum/preview?token=${GATE}`)));
      await again.goThroughAtum(who);
      expect(await again.post(status)).toEqual({ state: "go", url: "/account" });
      expect((await again.session())!.userId).toBe((await register.session())!.userId);
    });

    it("still goes through the normal signup, which records the consent", async () => {
      const { browser, who } = await created();
      const session = (await browser.session())!;
      const before = await one<{ id: string; status: string; email: string | null }>("SELECT id, status, email FROM public.accounts WHERE auth_user_id = $1", [session.userId]);
      expect(before).toMatchObject({ status: "pending", email: null });
      // Signed in, but not yet a member: nothing works before consent.
      expect(await browser.accountStatus()).toBeNull();
      expect(await count("consent_receipts WHERE account_id = $1", [before.id])).toBe(0);

      expect(await browser.completeSignup()).toMatchObject({ ok: true, grant_status: "granted", granted: { tour_credits: 1, chat_messages: 10 } });
      expect(await one("SELECT status, email, verified_via FROM public.accounts WHERE id = $1", [before.id])).toEqual({ status: "verified", email: null, verified_via: "atum" });
      expect(await count("consent_receipts WHERE account_id = $1", [before.id])).toBe(2);
      expect((await db.query("SELECT provider, label FROM public.account_identities_v WHERE account_id = $1", [before.id])).rows).toEqual([{ provider: "atum", label: "Atum" }]);
      expect(await browser.completeSignup()).toMatchObject({ ok: true, source: "replayed" });

      const again = new Browser();
      await again.goThroughAtum(who);
      expect(await again.post(status)).toEqual({ state: "go", url: "/account" });
      expect((await again.session())!.userId).toBe(session.userId);
    });

    it("never emails the placeholder address or signs in with it", async () => {
      const { browser } = await created();
      const { email } = (await browser.session())!.user;
      expect(email).toMatch(/^atum\+[0-9a-f]{32}@identity\.invalid$/);
      let sent = 0;
      setOtpSenderForTest(async () => { sent += 1; });
      await authPost(browser.request("/api/auth/email-otp/send-verification-otp", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ email, type: "sign-in" }) }));
      expect(sent).toBe(0);
    });

    it("gives the signup allowance to one Atum person once", async () => {
      const { browser, who, claim } = await created();
      await browser.completeSignup();
      await deliver("link.unlinked", claim, 1);
      // The same person on a new installation is a new account without a second gift.
      const moved: Identity = { ...identity(), sub: who.sub };
      const second = new Browser();
      await second.goThroughAtum(moved);
      await second.post(decision, { action: "create" });
      await deliver("claim.redeemed", lastClaim(), 1);
      await second.post(status);
      expect(await second.completeSignup()).toMatchObject({ ok: true, grant_status: "duplicate_identity", granted: { tour_credits: 0, chat_messages: 0 } });
    });

    it("creates nothing when signup is closed, cancelled or given an identity that is taken", async () => {
      const users = () => count("ba_user");
      const before = await users();
      process.env.ATUM_ID_SIGNUP_ENABLED = "false";
      const closed = new Browser();
      await closed.goThroughAtum(identity());
      expect(await closed.post(status)).toEqual({ state: "choose", signup: false });
      expect(await closed.post(decision, { action: "create" })).toEqual({ state: "message", code: "signup_disabled" });
      process.env.ATUM_ID_SIGNUP_ENABLED = "true";

      const cancelled = new Browser();
      await cancelled.goThroughAtum(identity());
      expect(await cancelled.post(decision, { action: "cancel" })).toEqual({ state: "go", url: "/signin" });
      expect(await cancelled.post(decision, { action: "create" })).toEqual({ state: "message", code: "expired" });
      expect(await users()).toBe(before);

      const { who } = await connected();
      const late = new Browser();
      await late.goThroughAtum({ ...who, state: "never_linked", epoch: 0 });
      expect(await late.post(decision, { action: "create" })).toEqual({ state: "message", code: "atum_already_linked" });
      expect(await late.session()).toBeNull();
    });

    it("gets back in with a recovery code after a disconnect, once per code", async () => {
      const { browser, claim } = await created();
      await browser.completeSignup();
      const { codes } = await browser.post(recovery, { action: "stage" });
      expect(codes).toHaveLength(8);
      const signedOut = new Browser();
      // Not confirmed yet, so not usable.
      expect(await signedOut.post(recovery, { action: "redeem", code: codes![0] })).toEqual({ state: "message", code: "recovery_invalid" });
      expect(await browser.post(recovery, { action: "confirm", code: "AAAAA-AAAAA-AAAAA-AAAAA" })).toEqual({ state: "message", code: "recovery_invalid" });
      expect(await browser.post(recovery, { action: "confirm", code: codes![0]!.toLowerCase() })).toEqual({ state: "saved" });
      expect((await browser.accountStatus())).toEqual({ linked: true, atum_only: true, recovery_codes: 8 });
      const userId = (await browser.session())!.userId;

      await deliver("link.unlinked", claim, 1);
      expect(await browser.session()).toBeNull();
      expect(await signedOut.post(recovery, { action: "redeem", code: codes![1] })).toEqual({ state: "go", url: "/account" });
      expect((await signedOut.session())!.userId).toBe(userId);
      expect(await new Browser().post(recovery, { action: "redeem", code: codes![1] })).toEqual({ state: "message", code: "recovery_invalid" });
      expect(await signedOut.accountStatus()).toEqual({ linked: false, atum_only: true, recovery_codes: 7 });
      const stored = JSON.stringify((await db.query("SELECT encode(code_hash, 'escape') AS h FROM public.atum_id_recovery_codes")).rows);
      expect(stored).not.toContain(codes![2]!.replaceAll("-", ""));
    });

    it("retires a superseded epoch before a delayed unlink, preserving recovery sessions", async () => {
      const { browser, claim, who } = await created();
      await browser.completeSignup();
      const { codes } = await browser.post(recovery, { action: "stage" });
      await browser.post(recovery, { action: "confirm", code: codes![0] });
      await deliver("link.unlinked", claim, 1);
      const recovered = new Browser();
      expect((await recovered.post(recovery, { action: "redeem", code: codes![1] })).state).toBe("go");
      const reconnect = async () => {
        await recovered.goThroughAtum(who, { intent: "link" });
        expect((await recovered.post(decision, { action: "connect" })).state).toBe("go");
        lastClaim().identity = who;
        return lastClaim();
      };
      const prior = await reconnect();
      const next = await reconnect();
      expect((await deliver("claim.redeemed", prior, 2)).status).toBe(200);
      const oldSession = new Browser();
      await oldSession.goThroughAtum(who);
      expect((await oldSession.post(status)).state).toBe("go");
      expect(await oldSession.session()).not.toBeNull();
      expect((await deliver("claim.redeemed", next, 3)).status).toBe(200);
      expect(await oldSession.session()).toBeNull();
      expect((await deliver("link.unlinked", prior, 2)).body.outcome).toBe("replayed");
      expect((await recovered.accountStatus())!.linked).toBe(true);
      expect((await deliver("link.unlinked", next, 3)).status).toBe(200);
      expect((await recovered.accountStatus())!.linked).toBe(false);
    });

    it("gives no recovery codes to an account that has an email", async () => {
      const browser = new Browser();
      await browser.emailSignIn();
      expect(await browser.post(recovery, { action: "stage" })).toEqual({ state: "message", code: "unavailable" });
    });
  });

  describe("the callback", () => {
    it("accepts a state once, only in the browser that started, and only as a navigation", async () => {
      const browser = new Browser();
      const { url: target } = await browser.post(start, { intent: "login" });
      const request = browser.approve(target!, identity());
      const query = new URL(request.url).search;

      const thief = new Browser();
      thief.jar.set("__Host-atum-id-rp", secret());
      expect((await callback(thief.request(`/auth/atum/callback${query}`, { headers: { "sec-fetch-mode": "navigate" } }))).headers.get("location")).toContain("error=expired");
      expect((await callback(browser.request(`/auth/atum/callback${query}`, { headers: { "sec-fetch-mode": "cors" } }))).status).toBe(400);
      // Neither attempt spent it.
      expect((await callback(request.clone())).headers.get("location")).toBe("/signin/atum");
      expect((await callback(request.clone())).headers.get("location")).toContain("error=expired");
    });

    it("returns to the sign-in page when the person says no or the state is old", async () => {
      const browser = new Browser();
      const { url: target } = await browser.post(start, { intent: "login", next: "/create" });
      const state = new URL(target!).searchParams.get("state")!;
      expect((await callback(browser.navigate({ error: "access_denied", state, iss: ISSUER }))).headers.get("location")).toBe("/signin/atum?error=cancelled&next=%2Fcreate");

      const late = new Browser();
      const second = await late.post(start, { intent: "login" });
      const request = late.approve(second.url!, identity());
      await db.query("UPDATE public.atum_id_transactions SET expires_at = now() - interval '1 second' WHERE spent_at IS NULL");
      expect((await callback(request)).headers.get("location")).toContain("error=expired");
    });

    it("refuses another site's POST, a foreign next and a signed-out link", async () => {
      const browser = new Browser();
      const post = (headers: Record<string, string>) => start(browser.request("/auth/atum/start", { method: "POST", headers, body: "{}" }));
      expect((await post({ "content-type": "application/json" })).status).toBe(403);
      expect((await post({ origin: "https://evil.example", "content-type": "application/json" })).status).toBe(403);
      expect((await post({ origin: ORIGIN, "content-type": "text/plain" })).status).toBe(400);
      expect(await browser.post(start, { intent: "link" })).toEqual({ state: "sign_in" });
      await browser.post(start, { intent: "login", next: "https://evil.example/x" });
      expect(await one("SELECT next_path FROM public.atum_id_transactions WHERE spent_at IS NULL ORDER BY expires_at DESC LIMIT 1")).toEqual({ next_path: "/account" });
    });
  });
});
