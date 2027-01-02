import { randomBytes, randomUUID } from "node:crypto";
import { AtumIdError, type AtumIdAuthorizationTransaction } from "@anka-ventures/expert-atum-id";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import {
  buildDeviceSetCookie, cookieReaderFromRequest, mintDeviceId, readDeviceId, readFirstTouch, safeNextPath,
} from "@/app/api/referral/_lib/first-touch";
import { mintAccountClaim } from "@/lib/atum/claims";
import { atumIdConfig, founderGate, matchesFounderToken, pilotAllowsAtum, type AtumIdConfig } from "@/lib/atum/config";
import {
  availabilityFor, clearCookie, COOKIES, json, message, notFound, randomSecret, readCookie, readPost, redirectTo, setCookie,
  step, FLOW_SECONDS,
} from "@/lib/atum/http";
import { seal, unseal } from "@/lib/atum/seal";
import type { AtumMessage } from "@/lib/atum/step";
import * as store from "@/lib/atum/store";
import { getBetterAuth } from "@/lib/auth/better-auth";
import { resolveIdentityPepper } from "@/lib/auth/email-canonical";
import type { Locale } from "@/lib/listings/schema";
import { checkRateLimit, RATE_LIMIT_RULES, type RateLimitRule } from "@/lib/ratelimit";
import { computeHmacSha256Buffer, computeHmacSha256Hex, extractTrustedClientIp } from "@/lib/security/verify";

/**
 * "Continue with Atum" (`atum.id/1`), docs/ATUM_ID_LOGIN.md.
 *
 *   start -> Atum -> callback -> /signin/atum, which polls `status` and posts `decision`
 *
 * The SDK does the OpenID Connect work. SQL (migration 022) holds every state and decides
 * every link. A sign-in never trusts the ID token alone: it needs the link that the signed
 * lifecycle event committed, at the same epoch.
 */

const localeOf = (value: unknown): Locale => (value === "en" ? "en" : "vi");
const nextOf = (value: unknown) => safeNextPath(value) ?? "/account";
const isSecret = (value: string | null): value is string => value !== null && /^[A-Za-z0-9_-]{43}$/.test(value);

function pathWith(path: string, locale: Locale, params: Record<string, string> = {}): string {
  const query = new URLSearchParams({ ...params, ...(locale === "en" ? { lang: "en" } : {}) }).toString();
  return query ? `${path}?${query}` : path;
}

const allowed = async (rule: RateLimitRule, request: Request) =>
  (await checkRateLimit({ rule, identifier: extractTrustedClientIp(request) })).allowed;

const sessionTokenOf = async (request: Request) => (await resolveAuthSessionFromHeaders(request.headers))?.sessionToken ?? null;

/** Any failure of ours or Atum's reads as "try again", never as a made-up state. */
async function guarded(work: () => Promise<Response>): Promise<Response> {
  try {
    return await work();
  } catch (error) {
    console.error(`[atum] sign-in step failed: ${error instanceof Error ? error.message : "unknown"}`);
    return message("unavailable", 503);
  }
}

// ---------------------------------------------------------------------------
// preview: lets one browser past the founder gate
// ---------------------------------------------------------------------------
export function handlePreview(request: Request): Response {
  const url = new URL(request.url);
  if (!founderGate()?.token) return notFound();
  if (url.searchParams.get("clear") === "1") {
    return matchesFounderToken(readCookie(request, COOKIES.founder))
      ? redirectTo("/signin", [clearCookie(COOKIES.founder)])
      : notFound();
  }
  const token = url.searchParams.get("token");
  if (!token || !matchesFounderToken(token)) return notFound();
  return redirectTo("/signin", [setCookie(COOKIES.founder, token, 24 * 60 * 60)]);
}

// ---------------------------------------------------------------------------
// start
// ---------------------------------------------------------------------------
export async function handleStart(request: Request): Promise<Response> {
  const config = availabilityFor(request).enabled ? atumIdConfig() : null;
  if (!config) return notFound();
  const body = await readPost(request);
  if (body instanceof Response) return body;
  return guarded(async () => {
    if (!(await allowed(RATE_LIMIT_RULES.atum_start, request))) return message("rate_limited", 429);
    const intent = body.intent === "link" ? "link" : "login";
    const known = readCookie(request, COOKIES.binding);
    const binding = isSecret(known) ? known : randomSecret();
    const { authorizationUrl, transaction } = await config.client.beginAuthorization({ intent: "sign_in", ttlSeconds: FLOW_SECONDS });
    const outcome = await store.beginTransaction({
      state: transaction.state,
      binding,
      sealed: seal(config.sealKey, `transaction:${transaction.state}`, transaction),
      intent,
      next: nextOf(body.next),
      locale: localeOf(body.locale),
      sessionToken: intent === "link" ? await sessionTokenOf(request) : null,
      expiresAt: new Date(transaction.expiresAt),
    });
    if (outcome === "signed_out") return step({ state: "sign_in" });
    if (outcome !== "ok") return message(outcome);
    return step({ state: "go", url: authorizationUrl }, [setCookie(COOKIES.binding, binding)]);
  });
}

// ---------------------------------------------------------------------------
// callback
// ---------------------------------------------------------------------------
export async function handleCallback(request: Request): Promise<Response> {
  const config = availabilityFor(request).enabled ? atumIdConfig() : null;
  if (!config) return notFound();
  let tx: store.SpentTransaction | null = null;
  try {
    const result = await config.client.handleCallback({
      // Behind the tunnel the request has an internal host; the registered address is the truth.
      request: { method: request.method, url: `${config.client.redirectUri}${new URL(request.url).search}`, headers: request.headers },
      browserBindingId: readCookie(request, COOKIES.binding),
      async consumeTransaction(state, binding) {
        const spent = await store.spendTransaction(state, binding);
        if (spent.status !== "ok") return { status: spent.status };
        tx = spent;
        return { status: "ok", transaction: unseal<AtumIdAuthorizationTransaction>(config.sealKey, `transaction:${state}`, spent.sealed) };
      },
    });
    const { intent, next_path, locale, account_id } = tx!;
    const { claims } = result;
    const id = randomUUID();
    const handle = randomSecret();
    const now = Date.now();
    await store.openContinuation({
      id,
      handle,
      intent,
      subject: claims.sub,
      installationId: claims.atum_installation_id,
      linkState: claims.atum_link_state,
      linkEpoch: claims.atum_link_epoch,
      sealed: seal(config.sealKey, `continuation:${id}`, {
        accessToken: result.accessToken,
        linkAttempt: claims.atum_link_state === "never_linked" ? claims.atum_link_attempt : null,
      } satisfies Grant),
      // A margin, so a token is not sent in its last seconds.
      tokenExpiresAt: new Date(now + (result.expiresIn - 15) * 1000),
      next: next_path,
      locale,
      accountId: account_id,
      expiresAt: new Date(now + FLOW_SECONDS * 1000),
    });
    return redirectTo(pathWith("/signin/atum", locale), [setCookie(COOKIES.flow, handle), clearCookie(COOKIES.link)]);
  } catch (error) {
    const reason = error instanceof AtumIdError ? (error.reason ?? error.code) : "internal";
    console.error(`[atum] callback refused: ${reason}`);
    if (reason === "not_navigation" || reason === "method_not_get") return json({ error: "bad_request" }, 400);
    const code: AtumMessage =
      error instanceof AtumIdError && error.oauthError === "access_denied" ? "cancelled"
      : error instanceof AtumIdError && error.code === "callback_rejected" ? "expired"
      : "unavailable";
    const spent = tx as store.SpentTransaction | null;
    return redirectTo(pathWith("/signin/atum", spent?.locale ?? "vi", { error: code, next: spent?.next_path ?? "/account" }), [clearCookie(COOKIES.flow)]);
  }
}

/** The part of a continuation that is encrypted at rest. */
interface Grant {
  readonly accessToken: string;
  readonly linkAttempt: string | null;
}

const grantOf = (config: AtumIdConfig, view: store.Continuation): Grant => {
  if (!view.sealed) throw new Error("continuation has no grant");
  return unseal<Grant>(config.sealKey, `continuation:${view.id}`, view.sealed);
};

interface FlowContext {
  readonly config: AtumIdConfig;
  readonly request: Request;
  readonly handle: string;
  readonly view: store.Continuation;
  readonly signupEnabled: boolean;
}

/** The identity this browser is working on, or the refusal to send back. */
async function openFlow(request: Request): Promise<{ body: Record<string, unknown>; flow: FlowContext } | Response> {
  const availability = availabilityFor(request);
  const config = availability.enabled ? atumIdConfig() : null;
  if (!config) return notFound();
  const body = await readPost(request);
  if (body instanceof Response) return body;
  const handle = readCookie(request, COOKIES.flow) ?? readCookie(request, COOKIES.link);
  const view = isSecret(handle) ? await store.readContinuation(handle, await sessionTokenOf(request)) : null;
  if (!view) return message("expired");
  return { body, flow: { config, request, handle: handle!, view, signupEnabled: availability.signupEnabled } };
}

const CLEAR_FLOW = [clearCookie(COOKIES.flow), clearCookie(COOKIES.link), clearCookie(COOKIES.binding)];

/** A new account still has to finish the normal sign-up, where its consent is recorded. */
const finished = (view: store.Continuation, cookies: readonly string[] = []) =>
  step({
    state: "go",
    url: view.link_account_status === "verified" || !view.link_account_status
      ? localizedNext(view)
      : pathWith("/signin", view.locale, { complete: "1", next: view.next_path }),
  }, [...CLEAR_FLOW, ...cookies]);

const localizedNext = ({ next_path, locale }: store.Continuation) =>
  locale === "en" && !/[?#]/.test(next_path) ? `${next_path}?lang=en` : next_path;

async function fail(handle: string, code: AtumMessage): Promise<Response> {
  await store.closeContinuation(handle, "failed", code);
  return message(code);
}

/**
 * Opens a Better Auth session and lets SQL decide if it may stand. The cookie leaves the
 * server only when `activate` recorded how the session was opened.
 */
async function openSession(request: Request, userId: string, activate: (sessionId: string) => Promise<boolean>): Promise<string[] | null> {
  const { headers, response } = await getBetterAuth().api.createAtumSession({ body: { userId }, headers: request.headers, returnHeaders: true });
  return response && (await activate(response.sessionId)) ? headers.getSetCookie() : null;
}

// ---------------------------------------------------------------------------
// status: where things stand, and the sign-in itself once Atum confirmed the link
// ---------------------------------------------------------------------------
export const handleStatus = (request: Request): Promise<Response> =>
  guarded(async () => {
    const opened = await openFlow(request);
    return opened instanceof Response ? opened : currentStep(opened.flow);
  });

async function currentStep({ config, request, handle, view, signupEnabled }: FlowContext): Promise<Response> {
  const signIn = async (): Promise<Response> => {
    if (view.link_account_status === "suspended" || !pilotAllowsAtum(view.link_email)) return fail(handle, "not_invited");
    const cookies = await openSession(request, view.link_user_id!, (id) => store.activateSession(handle, id));
    // Refused under the lock: something changed, and the next poll says what.
    return cookies ? finished(view, cookies) : step({ state: "pending" });
  };

  switch (view.status) {
    case "done":
      return finished(view);
    case "failed":
      return message((view.failure as AtumMessage | null) ?? "unavailable");
    case "cancelled":
      return message("cancelled");
    case "linking": {
      if (view.link_account_id) {
        if (view.creates_account) return signIn();
        await store.closeContinuation(handle, "done");
        return finished(view);
      }
      // Recover a lost receipt. Even a committed status still needs the matching signed event.
      if (view.claim_id && view.link_state === "never_linked" && (view.claim_age_seconds ?? 0) >= 5) {
        const { linkAttempt } = grantOf(config, view);
        const claim = linkAttempt ? await config.client.checkClaimStatus({ claimId: view.claim_id, linkAttempt }).catch(() => null) : null;
        if (claim?.status === "fenced") return fail(handle, "unavailable");
        if (claim?.status === "committed" && !(await store.confirmClaim(handle, claim))) return fail(handle, "unavailable");
      }
      return step({ state: "pending" });
    }
    case "open":
      if (view.link_state === "linked") {
        if (!view.link_account_id) return view.link_removed ? message("unlinked") : step({ state: "pending" });
        if (view.intent === "login") return signIn();
        return view.link_account_id === view.actor_account_id ? finished(view) : fail(handle, "atum_already_linked");
      }
      if (view.intent === "link") {
        if (!view.actor_account_id) return step({ state: "sign_in" });
        return step(needsToken(view) ? { state: "restart", intent: "link", next: view.next_path } : { state: "connect" });
      }
      return view.link_state === "unlinked" ? message("unlinked") : step({ state: "choose", signup: signupEnabled });
  }
}

const needsToken = (view: store.Continuation) => view.link_state === "never_linked" && !view.token_live;

// ---------------------------------------------------------------------------
// decision: existing | connect | create | cancel
// ---------------------------------------------------------------------------
export const handleDecision = (request: Request): Promise<Response> =>
  guarded(async () => {
    const opened = await openFlow(request);
    if (opened instanceof Response) return opened;
    const { body, flow } = opened;
    switch (body.action) {
      case "existing":
        if (!(await store.handOffContinuation(flow.handle))) return message("expired");
        return step({ state: "sign_in" }, [setCookie(COOKIES.link, flow.handle), clearCookie(COOKIES.flow)]);
      case "connect":
        return connect(flow);
      case "create":
        return create(flow);
      case "cancel":
        await store.closeContinuation(flow.handle, "cancelled");
        return step({ state: "go", url: pathWith("/signin", flow.view.locale) }, CLEAR_FLOW);
      default:
        return json({ error: "bad_request" }, 400);
    }
  });

async function connect(flow: FlowContext): Promise<Response> {
  const sessionToken = await sessionTokenOf(flow.request);
  if (!sessionToken) return step({ state: "sign_in" });
  if (needsToken(flow.view)) return step({ state: "restart", intent: "link", next: flow.view.next_path });
  const { outcome, account_id } = await store.bindAccount(flow.handle, sessionToken);
  if (outcome === "signed_out") return step({ state: "sign_in" });
  if (outcome === "account_changed") return fail(flow.handle, "expired");
  if (outcome !== "ok") return outcome === "expired" ? message("expired") : fail(flow.handle, outcome);
  return link(flow, account_id!);
}

async function create(flow: FlowContext): Promise<Response> {
  const { request, view, handle } = flow;
  if (!flow.signupEnabled) return message("signup_disabled");
  if (needsToken(view)) return step({ state: "restart", intent: "login", next: view.next_path });
  const ip = extractTrustedClientIp(request);
  if (!(await allowed(RATE_LIMIT_RULES.signup_ip, request))) return message("rate_limited", 429);

  // The same first-touch and abuse snapshot that the email sign-up takes.
  const cookies = cookieReaderFromRequest(request);
  const known = readDeviceId(cookies);
  const deviceId = known ?? mintDeviceId();
  const pepper = resolveIdentityPepper();
  const { outcome, account_id } = await store.createAccount({
    handle,
    email: `atum+${computeHmacSha256Hex(pepper, `atum_user:${view.subject_id}:${view.installation_id}`).slice(0, 32)}@identity.invalid`,
    locale: view.locale,
    refCode: readFirstTouch(cookies)?.code ?? null,
    ipHash: computeHmacSha256Buffer(pepper, `signup_ip:${ip}`),
    deviceHash: computeHmacSha256Buffer(pepper, `signup_device:${deviceId}`),
  });
  if (outcome !== "ok") return outcome === "expired" ? message("expired") : fail(handle, outcome);
  const response = await link(flow, account_id!);
  if (!known) response.headers.append("Set-Cookie", buildDeviceSetCookie(deviceId));
  return response;
}

/** Claims the account on Atum. The answer only says "sent"; the signed event makes the link. */
async function link({ config, handle, view }: FlowContext, accountId: string): Promise<Response> {
  const { accessToken, linkAttempt } = grantOf(config, view);
  const claim = await mintAccountClaim(config.link, accountId, linkAttempt ?? undefined);
  if (!claim) return fail(handle, "unavailable");
  if (!(await store.openClaim(handle, claim, linkAttempt !== null))) return message("expired");
  // After a disconnect atum.id/1 cannot link again, so the person confirms on Atum's own page.
  if (!linkAttempt) return step({ state: "go", url: claim.redemptionUrl });
  try {
    const receipt = await config.client.completeLink({ accessToken, claimId: claim.claimId, claimToken: claim.token });
    if (!(await store.confirmClaim(handle, receipt))) return fail(handle, "unavailable");
  } catch (error) {
    const code = error instanceof AtumIdError ? error.code : "server_error";
    console.error(`[atum] link completion: ${code}`);
    // These are final. After anything else the link may exist, and `status` finds out.
    if (code === "link_conflict") return fail(handle, "atum_already_linked");
    if (["link_denied", "invalid_token", "invalid_request", "invalid_client"].includes(code)) return fail(handle, "unavailable");
  }
  return step({ state: "pending" });
}

// ---------------------------------------------------------------------------
// recovery: stage | confirm (signed in), redeem (signed out)
// ---------------------------------------------------------------------------
const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
/** 100 random bits as XXXXX-XXXXX-XXXXX-XXXXX. */
const mintCode = () => Array.from(randomBytes(20), (byte) => CODE_ALPHABET[byte & 31]).join("").replace(/(.{5})(?=.)/g, "$1-");
const normalizeCode = (value: unknown) => {
  const code = typeof value === "string" ? value.toUpperCase().replace(/[^0-9A-Z]/g, "") : "";
  return code.length === 20 ? code : null;
};

export const handleRecovery = (request: Request): Promise<Response> =>
  guarded(async () => {
    const { enabled, recoveryOnly } = availabilityFor(request);
    if (!enabled && !recoveryOnly) return notFound();
    const body = await readPost(request);
    if (body instanceof Response) return body;
    if (!(await allowed(RATE_LIMIT_RULES.atum_recovery, request))) return message("rate_limited", 429);

    if (body.action === "redeem") {
      const code = normalizeCode(body.code);
      const userId = code && pilotAllowsAtum(null) ? await store.recoveryUser(code) : null;
      const cookies = userId ? await openSession(request, userId, (id) => store.activateRecoverySession(code!, id)) : null;
      return cookies ? step({ state: "go", url: pathWith("/account", localeOf(body.locale)) }, cookies) : message("recovery_invalid");
    }
    const sessionToken = await sessionTokenOf(request);
    if (!sessionToken) return step({ state: "sign_in" });
    if (body.action === "stage") {
      const codes = Array.from({ length: 8 }, mintCode);
      const staged = await store.stageRecoveryCodes(sessionToken, codes.map((code) => normalizeCode(code)!));
      return staged ? step({ state: "codes", codes }) : message("unavailable");
    }
    if (body.action === "confirm") {
      const code = normalizeCode(body.code);
      return code && (await store.confirmRecoveryCodes(sessionToken, code)) ? step({ state: "saved" }) : message("recovery_invalid");
    }
    return json({ error: "bad_request" }, 400);
  });
