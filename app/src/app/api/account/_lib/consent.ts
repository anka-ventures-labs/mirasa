import { digestNotice } from "@anka-ventures/expert-consent";
import { COPY_VERSION, getCopy } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";

/**
 * The notice shown beside every sign-in action (plan §3.1 "Consent").
 *
 * Uses the dedicated `auth_account.signin.consent_notice` key from the locked
 * copy table. The server derives the exact localized string here, digests it
 * with the SDK and records the receipt; the client never supplies notice text,
 * version or digest.
 */
export const SIGNUP_CONSENT_NOTICE_KEY = "auth_account.signin.consent_notice";

export function signupConsentNotice(locale: Locale): string {
  return getCopy(locale).auth_account.signin.consent_notice;
}

export function signupConsentNoticeVersion(locale: Locale): string {
  return `mirasa-copy/${COPY_VERSION}:${SIGNUP_CONSENT_NOTICE_KEY}:${locale}`;
}

export async function signupConsentNoticeDigest(locale: Locale): Promise<string> {
  return digestNotice(signupConsentNotice(locale));
}
