/**
 * Result types for the entitlement ledger (migration 004, plan §3.2).
 *
 * The discriminants follow `@anka-ventures/expert-commerce`: a reserve is a claim
 * (`acquired` | `replay` | `refused`), a settle is `settled`, a release is
 * `compensated`, and a repeat of a finished call reports `source: "replayed"`.
 * A refusal is a normal business outcome. Only programming errors and database
 * failures throw.
 */

export const ENTITLEMENT_KINDS = ["tour_credit", "chat_message"] as const;
export type EntitlementKind = (typeof ENTITLEMENT_KINDS)[number];

export type EntitlementHoldStatus = "active" | "settled" | "released" | "expired";

export type OperationSource = "executed" | "replayed";

export interface EntitlementHoldRef {
  readonly holdId: string;
  readonly status: EntitlementHoldStatus;
  /** `null` for tour credit holds, which never expire. */
  readonly expiresAt: Date | null;
}

export interface EntitlementBalance {
  readonly available: number;
  readonly reserved: number;
  readonly consumed: number;
}

export type AccountBalances = Readonly<Record<EntitlementKind, EntitlementBalance>>;

export type ReserveRefusalReason =
  /** Nothing available to hold. */
  | "insufficient"
  /** The scope key is already reserved by another account. */
  | "scope_conflict"
  /** The account is missing, still pending, or suspended. */
  | "account_ineligible";

export type ReserveEntitlementResult =
  | {
      readonly kind: "acquired";
      readonly hold: EntitlementHoldRef;
      readonly availableAfter: number;
    }
  | {
      /**
       * This scope was reserved before. `hold.status` is its current state: a
       * replay never charges again, and a held row is not proof the work ran.
       */
      readonly kind: "replay";
      readonly hold: EntitlementHoldRef;
      readonly availableAfter: number;
    }
  | {
      readonly kind: "refused";
      readonly reason: ReserveRefusalReason;
      readonly available: number | null;
    };

export type SettleRefusalReason =
  /** The hold was released before the settle arrived. */
  | "hold_released"
  /** The hold is past its expiry (swept or not). Release it; do not commit the work. */
  | "hold_expired"
  /** No such hold for this account. */
  | "not_found";

export type SettleEntitlementResult =
  | { readonly kind: "settled"; readonly source: OperationSource; readonly holdId: string }
  | { readonly kind: "refused"; readonly reason: SettleRefusalReason };

export type ReleaseRefusalReason =
  /** The hold was already consumed; a settled unit is not returned. */
  | "hold_settled"
  | "not_found";

export type ReleaseEntitlementResult =
  | {
      readonly kind: "compensated";
      readonly source: OperationSource;
      readonly holdId: string;
      /** `expired` when the hold was past its expiry at release time. */
      readonly holdStatus: "released" | "expired";
    }
  | { readonly kind: "refused"; readonly reason: ReleaseRefusalReason };

export type OperatorAdjustmentRefusalReason =
  | "account_ineligible"
  | "insufficient"
  | "not_found"
  /** The request id was already used for a different operation, actor or payload. */
  | "request_conflict";

export type OperatorGrantResult =
  | {
      readonly kind: "completed";
      readonly source: OperationSource;
      readonly amount: number;
      readonly available: number;
    }
  | {
      readonly kind: "refused";
      readonly source: OperationSource;
      readonly reason: Extract<
        OperatorAdjustmentRefusalReason,
        "account_ineligible" | "not_found" | "request_conflict"
      >;
    };

export type OperatorRevokeResult =
  | {
      readonly kind: "completed";
      readonly source: OperationSource;
      readonly amount: number;
      readonly available: number;
    }
  | {
      readonly kind: "refused";
      readonly source: OperationSource;
      readonly reason: Extract<
        OperatorAdjustmentRefusalReason,
        "insufficient" | "not_found" | "request_conflict"
      >;
    };

export interface EntitlementDriftRow {
  readonly problem: string;
  readonly accountId: string | null;
  readonly kind: string | null;
  readonly holdId: string | null;
  readonly detail: string;
}
