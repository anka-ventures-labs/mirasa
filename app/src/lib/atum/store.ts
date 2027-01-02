import { createHash } from "node:crypto";
import type { QueryResultRow } from "pg";
import { requirePool } from "@/lib/db/pool";
import type { Locale } from "@/lib/listings/schema";

/** Typed calls to the migration 022 functions, as `mirasa_auth`. Nothing here reads a table. */

export type AtumIntent = "login" | "link";

export const hashSecret = (purpose: string, secret: string): Buffer =>
  createHash("sha256").update(`mirasa-atum-id/1\0${purpose}\0${secret}`, "utf8").digest();

const handleHash = (handle: string) => hashSecret("continuation", handle);

async function rows<T extends QueryResultRow>(sql: string, params: unknown[]): Promise<T[]> {
  return (await requirePool("auth").query<T>(sql, params)).rows;
}

async function scalar<T>(call: string, params: unknown[]): Promise<T> {
  return (await rows<{ value: T }>(`SELECT public.${call} AS value`, params))[0]!.value;
}

export const beginTransaction = (input: {
  state: string; binding: string; sealed: Buffer; intent: AtumIntent; next: string; locale: Locale;
  sessionToken: string | null; expiresAt: Date;
}) =>
  scalar<"ok" | "signed_out" | "account_already_linked">("atum_id_begin($1, $2, $3, $4, $5, $6, $7, $8)", [
    hashSecret("state", input.state), hashSecret("binding", input.binding), input.sealed, input.intent, input.next,
    input.locale, input.sessionToken, input.expiresAt,
  ]);

export interface SpentTransaction {
  status: "ok" | "unknown" | "binding_mismatch" | "spent" | "expired";
  sealed: Buffer;
  intent: AtumIntent;
  next_path: string;
  locale: Locale;
  account_id: string | null;
}

export const spendTransaction = async (state: string, binding: string) =>
  (await rows<SpentTransaction & QueryResultRow>(`SELECT * FROM public.atum_id_spend($1, $2)`, [
    hashSecret("state", state), hashSecret("binding", binding),
  ]))[0]!;

export const openContinuation = (input: {
  id: string; handle: string; intent: AtumIntent; subject: string; installationId: string; linkState: string;
  linkEpoch: number; sealed: Buffer; tokenExpiresAt: Date; next: string; locale: Locale; accountId: string | null;
  expiresAt: Date;
}) =>
  scalar<void>("atum_id_open($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)", [
    input.id, handleHash(input.handle), input.intent, input.subject, input.installationId, input.linkState,
    input.linkEpoch, input.sealed, input.tokenExpiresAt, input.next, input.locale, input.accountId, input.expiresAt,
  ]);

export interface Continuation {
  id: string;
  status: "open" | "linking" | "done" | "failed" | "cancelled";
  intent: AtumIntent;
  subject_id: string;
  installation_id: string;
  link_state: "never_linked" | "linked" | "unlinked";
  sealed: Buffer | null;
  /** Atum's access token lives five minutes; the continuation lives ten. */
  token_live: boolean;
  next_path: string;
  locale: Locale;
  account_id: string | null;
  creates_account: boolean;
  failure: string | null;
  /** The verified account signed in to this browser. */
  actor_account_id: string | null;
  claim_id: string | null;
  /** Null once we have a receipt or confirmed commitment. */
  claim_age_seconds: number | null;
  /** The account this identity is linked to here, once the signed event says so. */
  link_account_id: string | null;
  link_removed: boolean;
  link_user_id: string | null;
  link_email: string | null;
  link_account_status: "pending" | "verified" | "suspended" | null;
}

export const readContinuation = async (handle: string, sessionToken: string | null): Promise<Continuation | null> =>
  (await rows<Continuation & QueryResultRow>(`SELECT * FROM public.atum_id_read($1, $2)`, [handleHash(handle), sessionToken]))[0] ?? null;

export const handOffContinuation = (handle: string) => scalar<boolean>("atum_id_handoff($1)", [handleHash(handle)]);

export type BindOutcome = "ok" | "signed_out" | "expired" | "account_changed" | "account_already_linked" | "atum_already_linked";

export const bindAccount = async (handle: string, sessionToken: string) =>
  (await rows<{ outcome: BindOutcome; account_id: string | null }>(`SELECT * FROM public.atum_id_bind($1, $2)`, [handleHash(handle), sessionToken]))[0]!;

export const createAccount = async (input: {
  handle: string; email: string; locale: Locale; refCode: string | null; ipHash: Buffer; deviceHash: Buffer;
}) =>
  (await rows<{ outcome: "ok" | "expired" | "atum_already_linked"; account_id: string | null }>(
    `SELECT * FROM public.atum_id_create_account($1, $2, $3, $4, $5, $6)`,
    [handleHash(input.handle), input.email, input.locale, input.refCode, input.ipHash, input.deviceHash],
  ))[0]!;

export const openClaim = (handle: string, claim: { claimId: string; refHash: string; expiresAt: Date }, bound: boolean) =>
  scalar<boolean>("atum_id_claim_open($1, $2, $3, $4, $5)", [handleHash(handle), claim.claimId, claim.refHash, bound, claim.expiresAt]);

export const confirmClaim = (handle: string, receipt: { claimId: string; installationId: string; linkEpoch: number }) =>
  scalar<boolean>("atum_id_claim_confirm($1, $2, $3, $4)", [handleHash(handle), receipt.claimId, receipt.installationId, receipt.linkEpoch]);

export const closeContinuation = (handle: string, status: "done" | "failed" | "cancelled", failure: string | null = null) =>
  scalar<void>("atum_id_close($1, $2, $3)", [handleHash(handle), status, failure]);

export const activateSession = (handle: string, sessionId: string) =>
  scalar<boolean>("atum_id_activate($1, $2)", [handleHash(handle), sessionId]);

export interface AtumAccountStatus {
  readonly linked: boolean;
  /** Atum created this account, so it has no email to sign in with. */
  readonly atum_only: boolean;
  readonly recovery_codes: number;
}

export const accountStatus = async (sessionToken: string): Promise<AtumAccountStatus | null> =>
  (await rows<AtumAccountStatus & QueryResultRow>(`SELECT * FROM public.atum_id_account_status($1)`, [sessionToken]))[0] ?? null;

const codeHash = (code: string) => hashSecret("recovery", code);

export const stageRecoveryCodes = (sessionToken: string, codes: readonly string[]) =>
  scalar<boolean>("atum_id_recovery_stage($1, $2::bytea[])", [sessionToken, codes.map(codeHash)]);
export const confirmRecoveryCodes = (sessionToken: string, code: string) =>
  scalar<boolean>("atum_id_recovery_confirm($1, $2)", [sessionToken, codeHash(code)]);
export const recoveryUser = async (code: string) =>
  (await rows<{ user_id: string }>(`SELECT user_id FROM public.atum_id_recovery_user($1)`, [codeHash(code)]))[0]?.user_id ?? null;
export const activateRecoverySession = (code: string, sessionId: string) =>
  scalar<boolean>("atum_id_recovery_activate($1, $2)", [codeHash(code), sessionId]);
