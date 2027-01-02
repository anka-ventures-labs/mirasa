import { createAtumIdClient, type AtumIdClient, type AtumIdJwks, type AtumIdPrivateJwk } from "@anka-ventures/expert-atum-id";
import { loadEd25519KeyRingFromEnv } from "@anka-ventures/expert-atum-id/lifecycle";
import { resolveAppOrigin } from "@/lib/auth/better-auth";
import { isPilotOwnerEmail, isPilotOwnerOnlyMode } from "@/lib/auth/email-canonical";
import { timingSafeEqualStrings } from "@/lib/security/verify";

/**
 * Environment for Atum linking and `atum.id/1` sign-in (docs/ATUM_ID_LOGIN.md). Anything
 * missing or inconsistent reads as "off": the button is hidden and the routes answer 404.
 * Server only.
 */
type Env = Record<string, string | undefined>;

export const ATUM_ID_ISSUER = "https://id.atumplatform.com/";
export const FOUNDER_COOKIE = "__Host-atum-id-preview";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const B64U_32_BYTES = /^[A-Za-z0-9_-]{43}$/;

export interface AtumIdAvailability {
  readonly enabled: boolean;
  readonly signupEnabled: boolean;
  readonly recoveryOnly: boolean;
}

export const ATUM_ID_OFF: AtumIdAvailability = { enabled: false, signupEnabled: false, recoveryOnly: false };

const value = (env: Env, name: string) => env[name]?.trim() ?? "";
const flag = (env: Env, name: string) => value(env, name) === "true";

/** The platform side: who sends lifecycle events and who issues claims. */
export interface AtumLinkConfig {
  readonly platformOrigin: string;
  readonly claimCredential: string;
  readonly refKey: string;
  readonly appId: string;
  readonly returnUri: string;
}

export function atumLinkConfig(env: Env = process.env): AtumLinkConfig | null {
  const config = {
    platformOrigin: value(env, "ATUM_PLATFORM_API_ORIGIN"),
    claimCredential: value(env, "ATUM_CLAIM_CREATE_CREDENTIAL"),
    refKey: value(env, "ATUM_LINK_REF_KEY"),
    appId: value(env, "ATUM_APP_ID"),
    returnUri: value(env, "ATUM_LINK_RETURN_URI") || `${resolveAppOrigin()}/account`,
  };
  return config.platformOrigin.startsWith("https://") && config.claimCredential && config.refKey.length >= 32 && UUID.test(config.appId)
    ? config
    : null;
}

/** Login needs the webhook: without it a link would never complete. */
function lifecycleConfigured(env: Env): boolean {
  return [
    "ATUM_LIFECYCLE_PUBLIC_KEY_CURRENT", "ATUM_LIFECYCLE_KEY_ID_CURRENT", "ATUM_LIFECYCLE_TOKEN_CURRENT",
    "ATUM_LIFECYCLE_AUDIENCE", "ATUM_PLATFORM_ISSUER", "ATUM_APP_ID", "ATUM_APP_VERSION_ID",
  ].every((name) => value(env, name));
}

export interface AtumIdConfig {
  readonly client: AtumIdClient;
  readonly sealKey: Buffer;
  readonly link: AtumLinkConfig;
  readonly signupEnabled: boolean;
}

/** Replaces the network in tests. */
let testFetch: typeof fetch | undefined;
export function setAtumFetchForTest(impl: typeof fetch | undefined): void {
  testFetch = impl;
}
export const atumFetch = (): typeof fetch => testFetch ?? fetch;

export function atumIdConfig(env: Env = process.env): AtumIdConfig | null {
  if (!flag(env, "ATUM_ID_LOGIN_ENABLED") || !lifecycleConfigured(env)) return null;
  const link = atumLinkConfig(env);
  const key = value(env, "ATUM_ID_TRANSACTION_KEY");
  const origin = resolveAppOrigin();
  if (
    !link ||
    !B64U_32_BYTES.test(key) ||
    value(env, "ATUM_ID_ISSUER") !== ATUM_ID_ISSUER ||
    // One registration: the identity, the webhook and the site must be the same app.
    value(env, "ATUM_ID_APP_ID") !== link.appId ||
    !UUID.test(value(env, "ATUM_ID_APPROVED_VERSION")) ||
    value(env, "ATUM_ID_APPROVED_VERSION") !== value(env, "ATUM_APP_VERSION_ID") ||
    value(env, "ATUM_LIFECYCLE_AUDIENCE") !== origin
  ) {
    return null;
  }
  try {
    // A malformed current or rotation key would leave every new link waiting.
    loadEd25519KeyRingFromEnv(env, { prefix: "ATUM_LIFECYCLE", ringName: "lifecycle" });
    const client = createAtumIdClient({
      issuer: ATUM_ID_ISSUER,
      clientId: value(env, "ATUM_ID_CLIENT_ID"),
      redirectUri: `${origin}/auth/atum/callback`,
      opJwks: JSON.parse(value(env, "ATUM_ID_JWKS")) as AtumIdJwks,
      clientPrivateJwk: JSON.parse(value(env, "ATUM_ID_CLIENT_PRIVATE_KEY_JWK")) as AtumIdPrivateJwk,
      fetch: atumFetch(),
    });
    return { client, sealKey: Buffer.from(key, "base64url"), link, signupEnabled: flag(env, "ATUM_ID_SIGNUP_ENABLED") };
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Founder gate
// ---------------------------------------------------------------------------

/** `null`: no gate. An unusable token still closes the gate, for everyone. */
export function founderGate(env: Env = process.env): { readonly token: string | null } | null {
  const token = value(env, "ATUM_ID_FOUNDER_GATE_TOKEN");
  if (!token) return null;
  return { token: token.length >= 32 ? token : null };
}

export function matchesFounderToken(candidate: string | null | undefined, env: Env = process.env): boolean {
  const token = founderGate(env)?.token;
  return Boolean(token && candidate && timingSafeEqualStrings(candidate, token));
}

/** What this browser may use. `founderCookie` is the value of `FOUNDER_COOKIE`. */
export function atumIdAvailability(founderCookie: string | null | undefined, env: Env = process.env): AtumIdAvailability {
  if (founderGate(env) && !matchesFounderToken(founderCookie, env)) return ATUM_ID_OFF;
  if (!flag(env, "ATUM_ID_LOGIN_ENABLED")) {
    return flag(env, "ATUM_ID_RECOVERY_ONLY_ENABLED") ? { ...ATUM_ID_OFF, recoveryOnly: true } : ATUM_ID_OFF;
  }
  const config = atumIdConfig(env);
  return config
    ? { enabled: true, signupEnabled: config.signupEnabled && pilotAllowsAtum(null, env), recoveryOnly: false }
    : ATUM_ID_OFF;
}

/**
 * The invited-only pilot also covers Atum. An open founder gate is the invitation: nobody
 * without the founder cookie gets this far. `email` is null for an account without one.
 */
export function pilotAllowsAtum(email: string | null, env: Env = process.env): boolean {
  return !isPilotOwnerOnlyMode() || founderGate(env) !== null || (email !== null && isPilotOwnerEmail(email));
}
