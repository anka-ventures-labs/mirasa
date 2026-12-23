/**
 * Private ops surface of the ledger (mirasa_ops). Only `/api/ops/*`, `/api/cron/*` and
 * their modules may import this file; a test checks that no public route reaches it.
 */
import { callLedgerFunction, LedgerContractError, singleRow, type LedgerCallOptions } from "./db";
import type { EntitlementDriftRow, EntitlementKind, OperatorGrantResult, OperatorRevokeResult } from "./types";

interface AdjustmentRow {
  outcome: string;
  replayed: boolean;
  amount: number;
  available: number | null;
}

export interface OperatorAdjustmentInput {
  /**
   * The ops request id, `[A-Za-z0-9_.:-]{8,128}`. It is bound to the operation,
   * the actor and the payload: a repeat returns the saved outcome, anything else
   * under the same id is refused as `request_conflict`.
   */
  readonly requestId: string;
  /** Resolved from the scoped ops token, never from request input. */
  readonly actor: string;
  readonly accountId: string;
  readonly kind: EntitlementKind;
  /** Bounded by `app_config.operator_adjust_max_*`. */
  readonly amount: number;
  readonly note?: string;
}

/** Audited operator grant to a verified account (`mirasa-ops grant`). */
export async function grantOperatorEntitlement(
  input: OperatorAdjustmentInput,
  options: LedgerCallOptions = {},
): Promise<OperatorGrantResult> {
  const row = singleRow(
    await callLedgerFunction<AdjustmentRow>(
      "ops",
      `SELECT outcome, replayed, amount, available
         FROM public.entitlement_operator_grant(
           $1::text, $2::text, $3::uuid, $4::text, $5::integer, $6::text)`,
      [
        input.requestId,
        input.actor,
        input.accountId,
        input.kind,
        input.amount,
        input.note ?? null,
      ],
      options,
    ),
    "entitlement_operator_grant",
  );
  const source = row.replayed ? "replayed" : "executed";

  switch (row.outcome) {
    case "granted":
      return { kind: "completed", source, amount: row.amount, available: row.available ?? 0 };
    case "account_ineligible":
    case "not_found":
    case "request_conflict":
      return { kind: "refused", source, reason: row.outcome };
    default:
      throw new LedgerContractError(
        `entitlement_operator_grant: unknown outcome '${row.outcome}'.`,
      );
  }
}

export interface OperatorRevokeInput extends OperatorAdjustmentInput {
  /** Defaults to `abuse`. */
  readonly reason?: "abuse" | "operator";
}

/**
 * Audited operator clawback. Debits the available balance only; a unit that is
 * held or consumed is never touched. Refuses without debit when the available
 * balance is smaller than the amount.
 */
export async function revokeOperatorEntitlement(
  input: OperatorRevokeInput,
  options: LedgerCallOptions = {},
): Promise<OperatorRevokeResult> {
  const row = singleRow(
    await callLedgerFunction<AdjustmentRow>(
      "ops",
      `SELECT outcome, replayed, amount, available
         FROM public.entitlement_revoke(
           $1::text, $2::text, $3::uuid, $4::text, $5::integer, $6::text, $7::text)`,
      [
        input.requestId,
        input.actor,
        input.accountId,
        input.kind,
        input.amount,
        input.reason ?? "abuse",
        input.note ?? null,
      ],
      options,
    ),
    "entitlement_revoke",
  );
  const source = row.replayed ? "replayed" : "executed";

  switch (row.outcome) {
    case "revoked":
      return { kind: "completed", source, amount: row.amount, available: row.available ?? 0 };
    case "insufficient":
    case "not_found":
    case "request_conflict":
      return { kind: "refused", source, reason: row.outcome };
    default:
      throw new LedgerContractError(`entitlement_revoke: unknown outcome '${row.outcome}'.`);
  }
}

/**
 * Sweeper for the ops timer: expires chat holds past their TTL and returns how
 * many it closed. Call it until it returns less than `limit`.
 */
export async function expireDueEntitlementHolds(
  limit = 100,
  options: LedgerCallOptions = {},
): Promise<number> {
  const row = singleRow(
    await callLedgerFunction<{ expired: number }>(
      "ops",
      `SELECT public.entitlement_expire_due($1::integer) AS expired`,
      [limit],
      options,
    ),
    "entitlement_expire_due",
  );
  return row.expired;
}

/** The drift check. Any row is an alert: balances, ledger and holds disagree. */
export async function getEntitlementDrift(
  options: LedgerCallOptions = {},
): Promise<EntitlementDriftRow[]> {
  const rows = await callLedgerFunction<{
    problem: string;
    account_id: string | null;
    kind: string | null;
    hold_id: string | null;
    detail: string;
  }>(
    "ops",
    `SELECT problem, account_id, kind, hold_id, detail FROM public.entitlement_drift`,
    [],
    options,
  );
  return rows.map((row) => ({
    problem: row.problem,
    accountId: row.account_id,
    kind: row.kind,
    holdId: row.hold_id,
    detail: row.detail,
  }));
}
