import {
  callLedgerFunction,
  LedgerContractError,
  singleRow,
  type LedgerCallOptions,
} from "./db";
import type {
  AccountBalances,
  EntitlementBalance,
  EntitlementHoldRef,
  EntitlementHoldStatus,
  EntitlementKind,
  ReleaseEntitlementResult,
  ReserveEntitlementResult,
  SettleEntitlementResult,
} from "./types";

export * from "./types";
export {
  LedgerContractError,
  type LedgerCallOptions,
  type LedgerQueryable,
} from "./db";

/**
 * Typed adapters over the entitlement functions of migration 004 (plan §3.2).
 *
 * The public app role can only hold, settle and release. Minting is not here:
 * credits enter through signup completion (`@/lib/referrals`), an audited
 * operator grant, or an audited referral decision.
 */

const SCOPE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function scopeKey(purpose: "tour_job" | "chat_turn", id: string): string {
  if (!SCOPE_ID.test(id)) {
    throw new Error(`Entitlement scope id must match ${SCOPE_ID.source}.`);
  }
  return `${purpose}:${id}`;
}

/** Scope of the one tour credit a draft submission holds (never expires). */
export function tourJobScope(draftId: string): string {
  return scopeKey("tour_job", draftId);
}

/** Scope of the one chat message an LC2 turn holds (expires after its TTL). */
export function chatTurnScope(turnId: string): string {
  return scopeKey("chat_turn", turnId);
}

interface HoldRow {
  outcome: string;
  hold_id: string | null;
  hold_status: string | null;
  hold_expires_at: Date | null;
  available_after: number | null;
}

function toHoldRef(row: HoldRow, fn: string): EntitlementHoldRef {
  if (!row.hold_id || !row.hold_status) {
    throw new LedgerContractError(`${fn} outcome '${row.outcome}' carried no hold.`);
  }
  return {
    holdId: row.hold_id,
    status: row.hold_status as EntitlementHoldStatus,
    expiresAt: row.hold_expires_at,
  };
}

export interface ReserveEntitlementInput {
  readonly accountId: string;
  readonly kind: EntitlementKind;
  /** Build with `tourJobScope` or `chatTurnScope`. A scope is reserved once, ever. */
  readonly scopeKey: string;
  /** Chat holds only, 1-600 seconds. Defaults to `app_config.chat_hold_ttl_seconds`. */
  readonly ttlSeconds?: number;
}

/**
 * Holds one unit for a scope. Idempotent per scope: a repeat returns the
 * original hold as `replay` and never charges again.
 */
export async function reserveEntitlement(
  input: ReserveEntitlementInput,
  options: LedgerCallOptions = {},
): Promise<ReserveEntitlementResult> {
  const row = singleRow(
    await callLedgerFunction<HoldRow>(
      "app",
      `SELECT outcome, hold_id, hold_status, hold_expires_at, available_after
         FROM public.entitlement_reserve($1::uuid, $2::text, $3::text, 1, $4::integer)`,
      [input.accountId, input.kind, input.scopeKey, input.ttlSeconds ?? null],
      options,
    ),
    "entitlement_reserve",
  );

  switch (row.outcome) {
    case "reserved":
      return {
        kind: "acquired",
        hold: toHoldRef(row, "entitlement_reserve"),
        availableAfter: row.available_after ?? 0,
      };
    case "replay_active":
    case "replay_settled":
    case "replay_released":
    case "replay_expired":
      return {
        kind: "replay",
        hold: toHoldRef(row, "entitlement_reserve"),
        availableAfter: row.available_after ?? 0,
      };
    case "insufficient":
    case "scope_conflict":
    case "account_ineligible":
      return { kind: "refused", reason: row.outcome, available: row.available_after };
    default:
      throw new LedgerContractError(`entitlement_reserve: unknown outcome '${row.outcome}'.`);
  }
}

interface HoldTransitionRow {
  outcome: string;
  hold_id: string | null;
  hold_status: string | null;
}

export interface HoldTransitionInput {
  /** The session's account. A hold of another account reports `not_found`. */
  readonly accountId: string;
  readonly holdId: string;
}

/**
 * Consumes an active, unexpired hold. Call it in the transaction that commits
 * the work. On `refused` do not commit the work; for `hold_expired` release the
 * hold in the same transaction that fails the turn.
 */
export async function settleEntitlement(
  input: HoldTransitionInput,
  options: LedgerCallOptions = {},
): Promise<SettleEntitlementResult> {
  const row = singleRow(
    await callLedgerFunction<HoldTransitionRow>(
      "app",
      `SELECT outcome, hold_id, hold_status
         FROM public.entitlement_settle($1::uuid, $2::uuid)`,
      [input.accountId, input.holdId],
      options,
    ),
    "entitlement_settle",
  );

  switch (row.outcome) {
    case "settled":
      return { kind: "settled", source: "executed", holdId: input.holdId };
    case "replay_settled":
      return { kind: "settled", source: "replayed", holdId: input.holdId };
    case "hold_released":
    case "hold_expired":
    case "not_found":
      return { kind: "refused", reason: row.outcome };
    default:
      throw new LedgerContractError(`entitlement_settle: unknown outcome '${row.outcome}'.`);
  }
}

export interface ReleaseEntitlementInput extends HoldTransitionInput {
  /** Short machine label stored on the hold, `[a-z0-9_]{1,64}` (e.g. `turn_failed`). */
  readonly reason?: string;
}

/**
 * Returns an active hold to the available balance. Idempotent. A hold past its
 * expiry closes as `expired`; a settled hold is refused.
 */
export async function releaseEntitlement(
  input: ReleaseEntitlementInput,
  options: LedgerCallOptions = {},
): Promise<ReleaseEntitlementResult> {
  const row = singleRow(
    await callLedgerFunction<HoldTransitionRow>(
      "app",
      `SELECT outcome, hold_id, hold_status
         FROM public.entitlement_release($1::uuid, $2::uuid, $3::text)`,
      [input.accountId, input.holdId, input.reason ?? null],
      options,
    ),
    "entitlement_release",
  );

  switch (row.outcome) {
    case "released":
    case "expired":
      return {
        kind: "compensated",
        source: "executed",
        holdId: input.holdId,
        holdStatus: row.outcome,
      };
    case "replay_released":
      return {
        kind: "compensated",
        source: "replayed",
        holdId: input.holdId,
        holdStatus: "released",
      };
    case "replay_expired":
      return {
        kind: "compensated",
        source: "replayed",
        holdId: input.holdId,
        holdStatus: "expired",
      };
    case "hold_settled":
    case "not_found":
      return { kind: "refused", reason: row.outcome };
    default:
      throw new LedgerContractError(`entitlement_release: unknown outcome '${row.outcome}'.`);
  }
}

const ZERO_BALANCE: EntitlementBalance = { available: 0, reserved: 0, consumed: 0 };

/** Both balances of one account. A kind with no row yet reads as zero. */
export async function getAccountBalances(
  accountId: string,
  options: LedgerCallOptions = {},
): Promise<AccountBalances> {
  const rows = await callLedgerFunction<{
    kind: string;
    available: number;
    reserved: number;
    consumed: number;
  }>(
    "app",
    `SELECT kind, available, reserved, consumed
       FROM public.entitlement_balances_get($1::uuid)`,
    [accountId],
    options,
  );

  const balances: Record<EntitlementKind, EntitlementBalance> = {
    tour_credit: ZERO_BALANCE,
    chat_message: ZERO_BALANCE,
  };
  for (const row of rows) {
    if (row.kind === "tour_credit" || row.kind === "chat_message") {
      balances[row.kind] = {
        available: row.available,
        reserved: row.reserved,
        consumed: row.consumed,
      };
    }
  }
  return balances;
}
