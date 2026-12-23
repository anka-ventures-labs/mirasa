import {
  isProductionRuntime,
  resolveAllowedTurnstileHostnames,
} from "@/lib/auth/better-auth";

const TURNSTILE_VERIFY_URL =
  "https://challenges.cloudflare.com/turnstile/v0/siteverify";

export type TurnstileResult =
  | { ok: true; mode: "verified" | "dev_bypass" }
  | {
      ok: false;
      reason:
        | "missing_token"
        | "invalid_token"
        | "hostname_mismatch"
        | "action_mismatch"
        | "turnstile_unconfigured"
        | "verification_error";
    };

export type TurnstileVerifier = (input: {
  token: string;
  remoteIp: string;
  expectedAction?: string;
}) => Promise<TurnstileResult>;

export interface VerifyTurnstileOptions {
  token: string | null | undefined;
  remoteIp: string;
  expectedAction?: string;
  allowedHostnames?: readonly string[];
  verifier?: TurnstileVerifier;
  fetchImpl?: typeof fetch;
}

/**
 * Fail-closed Cloudflare Turnstile verification (§4.8, §6.2 T29).
 *
 * - Missing or blank token -> `{ ok: false, reason: "missing_token" }` (callers return HTTP 403).
 * - In production, `TURNSTILE_SECRET_KEY` is mandatory (fail closed).
 * - In non-production, callers may inject a `verifier` / `fetchImpl` or explicitly set
 *   `MIRASA_TURNSTILE_BYPASS=1` for local dev without Cloudflare keys.
 */
export async function verifyTurnstileToken(
  options: VerifyTurnstileOptions,
): Promise<TurnstileResult> {
  const token = options.token?.trim() ?? "";

  if (options.verifier) {
    if (!token) {
      return { ok: false, reason: "missing_token" };
    }
    return options.verifier({
      token,
      remoteIp: options.remoteIp,
      expectedAction: options.expectedAction,
    });
  }

  const secret = process.env.TURNSTILE_SECRET_KEY?.trim();

  if (!secret) {
    if (isProductionRuntime()) {
      return { ok: false, reason: "turnstile_unconfigured" };
    }
    if (process.env.MIRASA_TURNSTILE_BYPASS === "1") {
      return { ok: true, mode: "dev_bypass" };
    }
    if (!token) {
      return { ok: false, reason: "missing_token" };
    }
    return { ok: false, reason: "turnstile_unconfigured" };
  }

  if (!token) {
    return { ok: false, reason: "missing_token" };
  }

  const fetchFn = options.fetchImpl ?? fetch;
  try {
    const form = new URLSearchParams();
    form.set("secret", secret);
    form.set("response", token);
    if (options.remoteIp && options.remoteIp !== "0.0.0.0") {
      form.set("remoteip", options.remoteIp);
    }

    const response = await fetchFn(TURNSTILE_VERIFY_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: form.toString(),
    });

    if (!response.ok) {
      return { ok: false, reason: "verification_error" };
    }

    const data = (await response.json()) as {
      success?: boolean;
      hostname?: string;
      action?: string;
    };

    if (!data.success) {
      return { ok: false, reason: "invalid_token" };
    }

    const allowedHosts =
      options.allowedHostnames ?? resolveAllowedTurnstileHostnames();
    if (
      allowedHosts.length > 0 &&
      (!data.hostname || !allowedHosts.includes(data.hostname))
    ) {
      return { ok: false, reason: "hostname_mismatch" };
    }

    if (
      options.expectedAction &&
      data.action !== options.expectedAction
    ) {
      return { ok: false, reason: "action_mismatch" };
    }

    return { ok: true, mode: "verified" };
  } catch {
    return { ok: false, reason: "verification_error" };
  }
}
