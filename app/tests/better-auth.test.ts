import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as authGet, POST as authPost } from "@/app/api/auth/[...all]/route";
import {
  getBetterAuth,
  getBetterAuthConfigSummary,
  resetBetterAuthForTest,
  setOtpSenderForTest,
} from "@/lib/auth/better-auth";
import {
  canonicalizeEmailForReward,
  isPilotOwnerEmail,
} from "@/lib/auth/email-canonical";

const ORIGINAL_ENV = { ...process.env };

describe("Better Auth configuration & guards (§3.1, §8.1)", () => {
  beforeEach(() => {
    resetBetterAuthForTest();
    delete process.env.DATABASE_URL;
    delete process.env.AUTH_DATABASE_URL;
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
    process.env.MIRASA_ENV = "development";
    process.env.APP_ORIGIN = "http://127.0.0.1:3110";
    process.env.BETTER_AUTH_URL = "http://127.0.0.1:3110";
    process.env.BETTER_AUTH_SECRET = "unit-test-better-auth-secret-32chars-min";
    process.env.MIRASA_PILOT_OWNER_ONLY = "1";
    process.env.PILOT_OWNER_EMAILS = "pilot@mirasa.test";
  });

  afterEach(() => {
    resetBetterAuthForTest();
    process.env = { ...ORIGINAL_ENV };
  });

  it("enforces strict production trustedOrigins, host-only Lax cookies, and zero trustedProviders", () => {
    process.env.MIRASA_ENV = "production";
    process.env.APP_ORIGIN = "https://mirasa.atumplatform.com";
    process.env.BETTER_AUTH_URL = "https://mirasa.atumplatform.com";
    process.env.TURNSTILE_SECRET_KEY = "test-turnstile-secret-key";

    const summary = getBetterAuthConfigSummary();
    expect(summary.baseURL).toBe("https://mirasa.atumplatform.com");
    expect(summary.trustedOrigins).toEqual(["https://mirasa.atumplatform.com"]);
    expect(summary.useSecureCookies).toBe(true);
    expect(summary.turnstileEnabled).toBe(true);
    expect(summary.accountLinkingTrustedProviders).toEqual([]);
    expect(summary.cookieAttributes).toEqual({
      httpOnly: true,
      sameSite: "lax",
      path: "/",
      hostOnly: true,
    });

    // Instantiating Better Auth with Turnstile + emailOTP succeeds cleanly
    const instance = getBetterAuth();
    expect(instance).toBeDefined();
    expect(typeof instance.handler).toBe("function");
  });

  it("canonicalizes Gmail/googlemail aliases for reward dedup without mangling ordinary domains", () => {
    expect(canonicalizeEmailForReward("A.B+promo@GoogleMail.com")).toBe(
      "ab@gmail.com",
    );
    expect(canonicalizeEmailForReward("ab@gmail.com")).toBe("ab@gmail.com");
    expect(canonicalizeEmailForReward("user+tag@proton.me")).toBe(
      "user@proton.me",
    );
    expect(canonicalizeEmailForReward("a.b+tag@custom-domain.vn")).toBe(
      "a.b+tag@custom-domain.vn",
    );
    expect(canonicalizeEmailForReward("not-an-email")).toBeNull();
    expect(canonicalizeEmailForReward("+onlytag@gmail.com")).toBeNull();
  });

  it("enforces pilot-owner allowlist", () => {
    expect(isPilotOwnerEmail("PILOT@mirasa.test")).toBe(true);
    expect(isPilotOwnerEmail("stranger@example.com")).toBe(false);
  });

  it("closes non-allowlisted auth routes, enforces Origin on POST, and supports pilot OTP sign-in", async () => {
    // Disallowed password reset path -> 404
    const resetReq = new Request(
      "http://127.0.0.1:3110/api/auth/request-password-reset",
      {
        method: "POST",
        headers: {
          Origin: "http://127.0.0.1:3110",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "pilot@mirasa.test" }),
      },
    );
    const resetRes = await authPost(resetReq);
    expect(resetRes.status).toBe(404);

    // Foreign Origin on POST -> 403
    const evilOriginReq = new Request(
      "http://127.0.0.1:3110/api/auth/email-otp/send-verification-otp",
      {
        method: "POST",
        headers: {
          Origin: "https://nobitax.atumplatform.com",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "pilot@mirasa.test", type: "sign-in" }),
      },
    );
    const evilRes = await authPost(evilOriginReq);
    expect(evilRes.status).toBe(403);

    // Ambiguous encoded path -> 400
    const badPathReq = new Request(
      "http://127.0.0.1:3110/api/auth/get-session%2f..%2fadmin",
      { method: "GET" },
    );
    const badPathRes = await authGet(badPathReq);
    expect(badPathRes.status).toBe(400);

    // Valid OTP send for pilot owner succeeds via memory adapter + captured OTP
    let capturedOtp = "";
    setOtpSenderForTest(async ({ otp }) => {
      capturedOtp = otp;
    });

    const otpReq = new Request(
      "http://127.0.0.1:3110/api/auth/email-otp/send-verification-otp",
      {
        method: "POST",
        headers: {
          Origin: "http://127.0.0.1:3110",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ email: "pilot@mirasa.test", type: "sign-in" }),
      },
    );
    const otpRes = await authPost(otpReq);
    expect(otpRes.status).toBe(200);
    expect(capturedOtp).toMatch(/^\d{6}$/);
  });
});
