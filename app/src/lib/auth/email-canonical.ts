import { computeHmacSha256Buffer } from "@/lib/security/verify";

const PLUS_TAG_PROVIDERS = new Set([
  "gmail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "icloud.com",
  "me.com",
  "proton.me",
  "protonmail.com",
  "fastmail.com",
]);

const DEV_FALLBACK_IDENTITY_PEPPER =
  "mirasa-dev-only-identity-pepper-not-for-production";

/**
 * Normalize a real email address for mail delivery and session lookup.
 * Separate from reward canonicalisation (§3.1).
 */
export function normalizeDeliveryEmail(rawEmail: string): string | null {
  const trimmed = rawEmail.trim().toLowerCase();
  const atIdx = trimmed.indexOf("@");
  if (atIdx <= 0 || atIdx !== trimmed.lastIndexOf("@")) {
    return null;
  }
  const local = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1);
  if (!local || !domain || !domain.includes(".") || /\s/.test(trimmed)) {
    return null;
  }
  if (domain.startsWith(".") || domain.endsWith(".") || domain.includes("..")) {
    return null;
  }
  return `${local}@${domain}`;
}

/**
 * Reward canonicalisation (§3.1):
 * - Trim and lowercase
 * - Map `googlemail.com` -> `gmail.com` before stripping Gmail dots & `+tag`
 * - Strip `+tag` only on providers with known alias semantics
 * - Reject malformed or empty results
 */
export function canonicalizeEmailForReward(rawEmail: string): string | null {
  const normalized = normalizeDeliveryEmail(rawEmail);
  if (!normalized) return null;

  const [rawLocal, rawDomain] = normalized.split("@");
  const domain = rawDomain === "googlemail.com" ? "gmail.com" : rawDomain;

  let local = rawLocal;
  if (PLUS_TAG_PROVIDERS.has(domain)) {
    const plusIdx = local.indexOf("+");
    if (plusIdx >= 0) {
      local = local.slice(0, plusIdx);
    }
  }
  if (domain === "gmail.com") {
    local = local.replace(/\./g, "");
  }

  if (!local || local.length === 0) {
    return null;
  }

  return `${local}@${domain}`;
}

export function resolveIdentityPepper(): string {
  const pepper = process.env.IDENTITY_PEPPER?.trim();
  if (pepper && pepper.length >= 16) {
    return pepper;
  }
  const isProd =
    process.env.MIRASA_ENV === "production" ||
    process.env.NODE_ENV === "production";
  if (isProd) {
    throw new Error("IDENTITY_PEPPER (>= 16 chars) is required in production.");
  }
  return DEV_FALLBACK_IDENTITY_PEPPER;
}

export function computeIdentityClaimHash(
  kind: "email" | "zalo_uid" | "phone" | "atum",
  canonicalValue: string,
  pepper = resolveIdentityPepper(),
): Buffer {
  const trimmed = canonicalValue.trim();
  if (!trimmed) {
    throw new Error("Canonical identity value must be non-empty.");
  }
  return computeHmacSha256Buffer(pepper, `${kind}:${trimmed}`);
}

/**
 * PR1 pilot-owner authentication gate (§8.1):
 * Active by default until PR2 opens general accounts (`MIRASA_PILOT_OWNER_ONLY=0`).
 */
export function isPilotOwnerOnlyMode(): boolean {
  const flag = process.env.MIRASA_PILOT_OWNER_ONLY?.trim();
  if (flag === "0" || flag?.toLowerCase() === "false") {
    return false;
  }
  return true;
}

export function getPilotOwnerEmails(): Set<string> {
  const raw = process.env.PILOT_OWNER_EMAILS ?? "";
  const emails = new Set<string>();
  for (const part of raw.split(",")) {
    const normalized = normalizeDeliveryEmail(part);
    if (normalized) {
      emails.add(normalized);
    }
  }
  return emails;
}

export function isPilotOwnerEmail(email: string): boolean {
  const normalized = normalizeDeliveryEmail(email);
  if (!normalized) return false;
  return getPilotOwnerEmails().has(normalized);
}
