/** Ops surface of referrals (mirasa_ops). Never import this from a public route or page. */
import { callLedgerFunction, LedgerContractError, singleRow, type LedgerCallOptions } from "@/lib/ledger/db";
import type { OperationSource } from "@/lib/ledger/types";

export interface DecideHeldReferralInput {
  /** Ops request id, `[A-Za-z0-9_.:-]{8,128}`, bound to the actor and payload. */
  readonly requestId: string;
  /** Resolved from the scoped ops token, never from request input. */
  readonly actor: string;
  readonly refereeAccountId: string;
  readonly decision: "approve" | "reject";
  readonly note?: string;
}

export type DecideHeldReferralResult =
  | {
      readonly kind: "completed";
      readonly source: OperationSource;
      /** `rewarded` grants the referrer one tour credit in the same transaction. */
      readonly status: "rewarded" | "rejected";
      readonly referrerAccountId: string;
    }
  | {
      readonly kind: "refused";
      readonly source: OperationSource;
      readonly reason:
        /** Already decided the same way by another request. Nothing changed. */
        | "already_decided"
        /** Already decided the other way. */
        | "decision_conflict"
        /** The referral is not held for review. */
        | "not_reviewable"
        /** Referrer or referee is no longer a verified, granted account. Reject instead. */
        | "ineligible"
        | "not_found"
        | "request_conflict";
    };

/** Approves or rejects a referral held for review (`mirasa-ops referral`). */
export async function decideHeldReferral(
  input: DecideHeldReferralInput,
  options: LedgerCallOptions = {},
): Promise<DecideHeldReferralResult> {
  const row = singleRow(
    await callLedgerFunction<{
      outcome: string;
      replayed: boolean;
      referral_status: string | null;
      referrer_id: string | null;
    }>(
      "ops",
      `SELECT outcome, replayed, referral_status, referrer_id
         FROM public.referral_decide($1::text, $2::text, $3::uuid, $4::text, $5::text)`,
      [
        input.requestId,
        input.actor,
        input.refereeAccountId,
        input.decision,
        input.note ?? null,
      ],
      options,
    ),
    "referral_decide",
  );
  const source = row.replayed ? "replayed" : "executed";

  switch (row.outcome) {
    case "rewarded":
    case "rejected":
      if (!row.referrer_id) {
        throw new LedgerContractError("referral_decide returned no referrer.");
      }
      return {
        kind: "completed",
        source,
        status: row.outcome,
        referrerAccountId: row.referrer_id,
      };
    case "already_decided":
    case "decision_conflict":
    case "not_reviewable":
    case "ineligible":
    case "not_found":
    case "request_conflict":
      return { kind: "refused", source, reason: row.outcome };
    default:
      throw new LedgerContractError(`referral_decide: unknown outcome '${row.outcome}'.`);
  }
}
