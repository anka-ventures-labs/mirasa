import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { captcha, emailOTP } from "better-auth/plugins";
import { Resend } from "resend";
import { atumSession, isAtumPlaceholderEmail } from "@/lib/atum/session";
import { getPool } from "@/lib/db/pool";
import {
  isPilotOwnerEmail,
  isPilotOwnerOnlyMode,
  normalizeDeliveryEmail,
} from "@/lib/auth/email-canonical";

const DEV_FALLBACK_AUTH_SECRET = "mirasa-dev-better-auth-secret-32chars-min";
const PRODUCTION_APP_ORIGIN = "https://mirasa.atumplatform.com";
const DEFAULT_DEV_APP_ORIGIN = "http://127.0.0.1:3110";
const DEFAULT_TURNSTILE_ACTION = "email_otp_send";

const DEV_TRUSTED_ORIGINS = [
  "http://127.0.0.1:3110",
  "http://localhost:3110",
  "http://127.0.0.1:3000",
  "http://localhost:3000",
] as const;

interface BetterAuthMemoryStore {
  [model: string]: Record<string, unknown>[];
  ba_user: Record<string, unknown>[];
  ba_session: Record<string, unknown>[];
  ba_account: Record<string, unknown>[];
  ba_verification: Record<string, unknown>[];
  ba_rate_limit: Record<string, unknown>[];
}

function createEmptyMemoryStore(): BetterAuthMemoryStore {
  return {
    ba_user: [],
    ba_session: [],
    ba_account: [],
    ba_verification: [],
    ba_rate_limit: [],
  };
}

export type OtpSender = (payload: {
  email: string;
  otp: string;
  type: "sign-in";
}) => Promise<void>;

let testOtpSender: OtpSender | null = null;

export function setOtpSenderForTest(sender: OtpSender | null): void {
  testOtpSender = sender;
}

export function isProductionRuntime(): boolean {
  return (
    process.env.MIRASA_ENV === "production" ||
    process.env.NODE_ENV === "production"
  );
}

export function resolveAppOrigin(): string {
  const configured =
    process.env.BETTER_AUTH_URL?.trim() || process.env.APP_ORIGIN?.trim();
  if (configured) {
    return configured.replace(/\/+$/, "");
  }
  return isProductionRuntime() ? PRODUCTION_APP_ORIGIN : DEFAULT_DEV_APP_ORIGIN;
}

export function resolveBetterAuthSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET?.trim();
  if (!secret || secret.length < 16) {
    if (isProductionRuntime()) {
      throw new Error(
        "BETTER_AUTH_SECRET (>= 16 chars) is required in production.",
      );
    }
    return DEV_FALLBACK_AUTH_SECRET;
  }
  return secret;
}

export function resolveTrustedOrigins(baseURL = resolveAppOrigin()): string[] {
  const origins = new Set<string>([baseURL]);
  if (!isProductionRuntime()) {
    for (const devOrigin of DEV_TRUSTED_ORIGINS) {
      origins.add(devOrigin);
    }
  }
  return [...origins];
}

export function shouldUseSecureAuthCookies(
  baseURL = resolveAppOrigin(),
): boolean {
  return baseURL.toLowerCase().startsWith("https://");
}

export function isGoogleOAuthEnabled(): boolean {
  return Boolean(
    process.env.GOOGLE_CLIENT_ID?.trim() &&
      process.env.GOOGLE_CLIENT_SECRET?.trim(),
  );
}

export function resolveAllowedTurnstileHostnames(
  baseURL = resolveAppOrigin(),
): string[] {
  try {
    const parsed = new URL(baseURL);
    return [parsed.hostname];
  } catch {
    return [];
  }
}

async function dispatchSignInOtpEmail(input: {
  email: string;
  otp: string;
}): Promise<void> {
  if (testOtpSender) {
    await testOtpSender({ email: input.email, otp: input.otp, type: "sign-in" });
    return;
  }

  const resendKey = process.env.RESEND_API_KEY?.trim();
  const mailFrom = process.env.MAIL_FROM?.trim() || "Mirasa <mirasa@atumplatform.com>";

  if (!resendKey) {
    if (isProductionRuntime()) {
      throw new Error("RESEND_API_KEY is required to send OTP emails in production.");
    }
    return;
  }

  const resend = new Resend(resendKey);
  await resend.emails.send({
    from: mailFrom,
    to: input.email,
    subject: "Mã đăng nhập Mirasa / Mirasa sign-in code",
    text: [
      `Mã xác thực Mirasa của bạn là: ${input.otp}`,
      "Mã có hiệu lực trong 10 phút. Không chia sẻ mã này với bất kỳ ai.",
      "",
      `Your Mirasa sign-in code is: ${input.otp}`,
      "It expires in 10 minutes. Do not share this code with anyone.",
    ].join("\n"),
  });
}

function buildConfigSignature(usePg: boolean): string {
  return [
    usePg ? "pg" : "memory",
    resolveAppOrigin(),
    process.env.BETTER_AUTH_SECRET?.trim() ?? "",
    process.env.GOOGLE_CLIENT_ID?.trim() ?? "",
    process.env.GOOGLE_CLIENT_SECRET?.trim() ?? "",
    process.env.TURNSTILE_SECRET_KEY?.trim() ?? "",
    process.env.TURNSTILE_EXPECTED_ACTION?.trim() ?? "",
    process.env.MIRASA_PILOT_OWNER_ONLY?.trim() ?? "",
    process.env.PILOT_OWNER_EMAILS?.trim() ?? "",
    process.env.MIRASA_ENV ?? "",
    process.env.NODE_ENV ?? "",
  ].join("|");
}

function createBetterAuthInstance(memoryStore: BetterAuthMemoryStore) {
  const baseURL = resolveAppOrigin();
  const secret = resolveBetterAuthSecret();
  const trustedOrigins = resolveTrustedOrigins(baseURL);
  const useSecureCookies = shouldUseSecureAuthCookies(baseURL);
  const isProd = isProductionRuntime();

  const googleClientId = process.env.GOOGLE_CLIENT_ID?.trim();
  const googleClientSecret = process.env.GOOGLE_CLIENT_SECRET?.trim();
  const socialProviders =
    googleClientId && googleClientSecret
      ? {
          google: {
            clientId: googleClientId,
            clientSecret: googleClientSecret,
            prompt: "select_account" as const,
          },
        }
      : undefined;

  const turnstileSecretKey = process.env.TURNSTILE_SECRET_KEY?.trim();
  if (isProd && !turnstileSecretKey) {
    throw new Error("TURNSTILE_SECRET_KEY is required in production.");
  }

  const plugins = [
    atumSession(),
    emailOTP({
      expiresIn: 600,
      allowedAttempts: 3,
      storeOTP: "hashed",
      changeEmail: {
        enabled: false,
      },
      async sendVerificationOTP({ email, otp, type }) {
        // Only sign-in OTP is permitted (§3.1)
        if (type !== "sign-in") {
          throw new Error("Unsupported OTP type.");
        }
        const normalized = normalizeDeliveryEmail(email);
        if (!normalized || isAtumPlaceholderEmail(normalized)) {
          throw new Error("Invalid email address.");
        }
        if (isPilotOwnerOnlyMode() && !isPilotOwnerEmail(normalized)) {
          throw new Error("Sign-in is restricted to invited pilot owners.");
        }
        await dispatchSignInOtpEmail({ email: normalized, otp });
      },
    }),
    ...(turnstileSecretKey
      ? [
          captcha({
            provider: "cloudflare-turnstile",
            secretKey: turnstileSecretKey,
            endpoints: ["/email-otp/send-verification-otp"],
            allowedHostnames: resolveAllowedTurnstileHostnames(baseURL),
            expectedAction:
              process.env.TURNSTILE_EXPECTED_ACTION?.trim() ||
              DEFAULT_TURNSTILE_ACTION,
          }),
        ]
      : []),
  ];

  const pgPool = getPool("auth");
  const database = pgPool ?? memoryAdapter(memoryStore);

  return betterAuth({
    database,
    baseURL,
    secret,
    trustedOrigins,
    advanced: {
      useSecureCookies,
      cookiePrefix: "mirasa",
      defaultCookieAttributes: {
        httpOnly: true,
        sameSite: "lax",
        path: "/",
        secure: useSecureCookies,
      },
      ...(isProd
        ? { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } }
        : {}),
    },
    emailAndPassword: {
      enabled: false,
    },
    ...(socialProviders ? { socialProviders } : {}),
    plugins,
    databaseHooks: {
      user: {
        create: {
          before: async (user) => {
            const normalized = normalizeDeliveryEmail(String(user.email ?? ""));
            // Only migration 022 creates the placeholder user of an Atum account.
            if (!normalized || isAtumPlaceholderEmail(normalized)) {
              return false;
            }
            if (isPilotOwnerOnlyMode() && !isPilotOwnerEmail(normalized)) {
              return false;
            }
            return {
              data: {
                ...user,
                email: normalized,
              },
            };
          },
        },
      },
    },
    user: {
      modelName: "ba_user",
      fields: {
        emailVerified: "email_verified",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    session: {
      modelName: "ba_session",
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
        ipAddress: "ip_address",
        userAgent: "user_agent",
        userId: "user_id",
      },
    },
    account: {
      modelName: "ba_account",
      fields: {
        accountId: "account_id",
        providerId: "provider_id",
        userId: "user_id",
        accessToken: "access_token",
        refreshToken: "refresh_token",
        idToken: "id_token",
        accessTokenExpiresAt: "access_token_expires_at",
        refreshTokenExpiresAt: "refresh_token_expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
      // Verified email account linking ONLY; no trusted-provider bypass (§3.1)
      accountLinking: {
        enabled: true,
        trustedProviders: [],
        requireLocalEmailVerified: true,
      },
    },
    verification: {
      modelName: "ba_verification",
      fields: {
        expiresAt: "expires_at",
        createdAt: "created_at",
        updatedAt: "updated_at",
      },
    },
    rateLimit: {
      enabled: true,
      window: 60,
      max: 30,
      storage: "database",
      modelName: "ba_rate_limit",
      fields: {
        lastRequest: "last_request",
      },
      customRules: {
        "/email-otp/send-verification-otp": { window: 900, max: 3 },
        "/sign-in/email-otp": { window: 300, max: 5 },
      },
    },
  });
}

export type BetterAuthInstance = ReturnType<typeof createBetterAuthInstance>;

interface CachedBetterAuthState {
  signature: string;
  memoryStore: BetterAuthMemoryStore;
  instance: BetterAuthInstance;
}

declare global {
  var __mirasaBetterAuthState: CachedBetterAuthState | undefined;
}

export function getBetterAuth(): BetterAuthInstance {
  const usePg = Boolean(getPool("auth"));
  const signature = buildConfigSignature(usePg);
  const existing = globalThis.__mirasaBetterAuthState;

  if (existing && existing.signature === signature) {
    return existing.instance;
  }

  const memoryStore =
    existing && !usePg ? existing.memoryStore : createEmptyMemoryStore();

  const instance = createBetterAuthInstance(memoryStore);
  globalThis.__mirasaBetterAuthState = {
    signature,
    memoryStore,
    instance,
  };
  return instance;
}

export function resetBetterAuthForTest(): void {
  globalThis.__mirasaBetterAuthState = undefined;
  testOtpSender = null;
}

/**
 * Safe diagnostic summary of the current auth posture (never returns secrets).
 */
export function getBetterAuthConfigSummary() {
  const baseURL = resolveAppOrigin();
  return {
    baseURL,
    trustedOrigins: resolveTrustedOrigins(baseURL),
    useSecureCookies: shouldUseSecureAuthCookies(baseURL),
    googleOAuthEnabled: isGoogleOAuthEnabled(),
    turnstileEnabled: Boolean(process.env.TURNSTILE_SECRET_KEY?.trim()),
    pilotOwnerOnly: isPilotOwnerOnlyMode(),
    accountLinkingTrustedProviders: [] as string[],
    cookieAttributes: {
      httpOnly: true,
      sameSite: "lax" as const,
      path: "/",
      hostOnly: true,
    },
  };
}
