import {
  deriveReferralCode,
} from "@anka-ventures/expert-commerce";
import {
  canonicalizeEmailForReward,
  computeIdentityClaimHash,
} from "@/lib/auth/email-canonical";
import {
  callLedgerFunction,
  LedgerContractError,
  singleRow,
  type LedgerCallOptions,
} from "@/lib/ledger/db";
import type { OperationSource } from "@/lib/ledger/types";

/**
 * Typed adapters for signup completion and referrals (migration 004, plan §3.3).
 *
 * `completeAccountSignup` belongs to the trusted verified-session bridge
 * (`mirasa_auth`). Derive every input server-side from the verified Better Auth
 * user; never pass request fields. The referral code a signup counts for is the
 * first-touch snapshot frozen on the pending account, not an argument.
 */

export const REFERRAL_CODE_PREFIX = "MIRA";
export const REFERRAL_CODE_LENGTH = 16;
/** Domain separation only. Referral codes are not secrets and unlock nothing (T8). */
export const REFERRAL_CODE_SALT = "mirasa-referral-v1";

const MAX_CODE_ATTEMPTS = 4;

export type ReferralStatus =
  | "pending"
  | "rewarded"
  | "held_review"
  | "rejected"
  | "ineligible";

export type SignupGrantStatus = "granted" | "duplicate_identity";

export interface CompleteAccountSignupInput {
  readonly accountId: string;
  /** The verified email of the bound Better Auth user, or its Atum subject for `atum`. */
  readonly verifiedEmail: string;
  readonly verifiedVia: "email_otp" | "google" | "atum";
  /** Override the referral-code salt (tests). */
  readonly referralCodeSalt?: string;
  /** Override the identity pepper (tests). Defaults to `IDENTITY_PEPPER`. */
  readonly identityPepper?: string;
}

export type CompleteAccountSignupResult =
  | {
      readonly kind: "completed";
      /** `replayed`: the account was completed earlier; nothing was granted now. */
      readonly source: OperationSource;
      /**
       * `duplicate_identity`: an alias of an identity that already earned. The
       * account works but gets no allowance and does not count as a referral.
       */
      readonly grantStatus: SignupGrantStatus;
      /** What the original completion granted. */
      readonly granted: { readonly tourCredits: number; readonly chatMessages: number };
      /** Status of this account's first-touch referral, or `null` without one. */
      readonly referral: ReferralStatus | null;
      /** The account's own code; `null` for a duplicate identity. */
      readonly referralCode: string | null;
    }
  | {
      readonly kind: "refused";
      readonly reason:
        | "suspended"
        /** No bound auth user with a verified email. */
        | "not_verified"
        | "not_found"
        /** The email cannot be canonicalised for the reward identity. */
        | "invalid_email";
    }
  | {
      /** Every derived referral code collided. Nothing was written; retry later. */
      readonly kind: "unknown";
      readonly reason: "referral_code_collision";
    };

interface SignupRow {
  outcome: string;
  replayed: boolean;
  grant_status: string | null;
  tour_credits: number;
  chat_messages: number;
  referral_status: string | null;
  referral_code: string | null;
}

/**
 * Completes a pending, verified account in one transaction: claims the canonical
 * identity, grants the signup allowance once, and settles the first-touch
 * referral (rewarded up to the caps, then held for review).
 *
 * Safe to call on every authenticated request until it reports `completed`:
 * a repeat returns the original result with `source: "replayed"`.
 */
export async function completeAccountSignup(
  input: CompleteAccountSignupInput,
  options: LedgerCallOptions = {},
): Promise<CompleteAccountSignupResult> {
  const atum = input.verifiedVia === "atum";
  const kind = atum ? "atum" : "email";
  const canonical = atum ? input.verifiedEmail : canonicalizeEmailForReward(input.verifiedEmail);
  if (!canonical) {
    return { kind: "refused", reason: "invalid_email" };
  }
  const identityHash = input.identityPepper
    ? computeIdentityClaimHash(kind, canonical, input.identityPepper)
    : computeIdentityClaimHash(kind, canonical);
  const baseSalt = input.referralCodeSalt ?? REFERRAL_CODE_SALT;

  for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt += 1) {
    // A collision between two accounts' derived codes is retried with a fresh salt.
    const ownCode = await deriveReferralCode(input.accountId, {
      prefix: REFERRAL_CODE_PREFIX,
      length: REFERRAL_CODE_LENGTH,
      salt: attempt === 0 ? baseSalt : `${baseSalt}:retry-${attempt}`,
    });

    const row = singleRow(
      await callLedgerFunction<SignupRow>(
        "auth",
        `SELECT outcome, replayed, grant_status, tour_credits, chat_messages,
                referral_status, referral_code
           FROM ${atum
             ? "public.atum_id_complete_signup($1::uuid, $2::bytea, $3::text)"
             : "public.account_complete_signup($1::uuid, $2::bytea, $3::text, $4::text)"}`,
        atum ? [input.accountId, identityHash, ownCode] : [input.accountId, identityHash, input.verifiedVia, ownCode],
        options,
      ),
      "account_complete_signup",
    );

    switch (row.outcome) {
      case "verified":
      case "verified_no_grant":
        return {
          kind: "completed",
          source: row.replayed ? "replayed" : "executed",
          grantStatus: row.outcome === "verified" ? "granted" : "duplicate_identity",
          granted: { tourCredits: row.tour_credits, chatMessages: row.chat_messages },
          referral: row.referral_status as ReferralStatus | null,
          referralCode: row.referral_code,
        };
      case "suspended":
      case "not_verified":
      case "not_found":
        return { kind: "refused", reason: row.outcome };
      case "code_collision":
        continue;
      default:
        throw new LedgerContractError(
          `account_complete_signup: unknown outcome '${row.outcome}'.`,
        );
    }
  }

  return { kind: "unknown", reason: "referral_code_collision" };
}

export interface ReferralSummary {
  /** `null` until the account completes signup with a granted identity. */
  readonly referralCode: string | null;
  readonly inviteLink: string | null;
  /** Counts only; referee identities are never projected (§3.3). */
  readonly referredCount: number;
  readonly rewardedCount: number;
  readonly inReviewCount: number;
  readonly tourCreditsEarned: number;
}

/**
 * The account page's referral summary. There is no stored counter: every number
 * is a `COUNT(*)` over the attributions at read time.
 */
export async function getReferralSummary(
  accountId: string,
  origin: string,
  options: LedgerCallOptions = {},
): Promise<ReferralSummary> {
  const row = singleRow(
    await callLedgerFunction<{
      referral_code: string | null;
      referred_count: number;
      rewarded_count: number;
      in_review_count: number;
      tour_credits_earned: number;
    }>(
      "app",
      `SELECT referral_code, referred_count, rewarded_count, in_review_count,
              tour_credits_earned
         FROM public.referral_summary_get($1::uuid)`,
      [accountId],
      options,
    ),
    "referral_summary_get",
  );

  return {
    referralCode: row.referral_code,
    inviteLink: row.referral_code
      ? new URL(`/r/${encodeURIComponent(row.referral_code)}`, origin).href
      : null,
    referredCount: row.referred_count,
    rewardedCount: row.rewarded_count,
    inReviewCount: row.in_review_count,
    tourCreditsEarned: row.tour_credits_earned,
  };
}
