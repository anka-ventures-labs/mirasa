import { randomUUID } from "node:crypto";
import type { ChatMessagePart } from "@anka-ventures/expert-react";
import type { Pool, PoolClient } from "pg";
import { getPool } from "@/lib/db/pool";
import {
  chatTurnScope,
  releaseEntitlement,
  reserveEntitlement,
  settleEntitlement,
} from "@/lib/ledger";
import { toPublicListing } from "@/lib/listings/loader";
import type { ListingDossierV1, Locale } from "@/lib/mira/types";
import type {
  ConversationRecord,
  ConversationTurnRecord,
  HistoryTurnPair,
  HostEffect,
  PublicListingContext,
  TurnGateOutcome,
  TurnSkillId,
  TurnSurface,
  TurnTier,
} from "./types";

export const MIRA_APP_ID = "mirasa";
export const CORE_CONSENT_PURPOSE = "core";
export const MIRA_CHAT_CONSENT_PURPOSE = "mira_chat";

export interface ConsentCheckResult {
  readonly active: boolean;
  readonly latestSeq: number;
  readonly reason?: "missing_consent" | "withdrawn";
}

export type AdmitTurnResult =
  | {
      readonly kind: "admitted";
      readonly turn: ConversationTurnRecord;
      readonly holdId: string | null;
      readonly messagesRemaining: number;
    }
  | {
      readonly kind: "existing";
      readonly turn: ConversationTurnRecord;
    }
  | {
      readonly kind: "quota_exhausted";
      readonly available: number;
    }
  | {
      readonly kind: "account_ineligible";
    }
  | {
      readonly kind: "consent_required";
    };

export type CommitTurnResult =
  | {
      readonly kind: "committed";
      readonly turn: ConversationTurnRecord;
    }
  | {
      readonly kind: "aborted_conflict";
      readonly reason:
        | "consent_withdrawn"
        | "hold_expired"
        | "listing_unavailable"
        | "stale_dossier_version"
        | "turn_not_admitted";
    };

export interface TurnStore {
  loadPublicListing(input: {
    listingId?: string;
    slug?: string;
  }): Promise<PublicListingContext | null>;

  getOrCreateConversation(input: {
    initialId?: string;
    conversationId?: string;
    accountId: string;
    listingId: string;
    surface: TurnSurface;
    skill: TurnSkillId;
    locale: Locale;
  }): Promise<
    | { ok: true; conversation: ConversationRecord }
    | { ok: false; reason: "forbidden" | "not_found" }
  >;

  checkAccountConsent(accountId: string): Promise<ConsentCheckResult>;

  findTurnByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ConversationTurnRecord | null>;

  getRecentVerifiedHistory(
    conversationId: string,
    limit: number,
  ): Promise<HistoryTurnPair[]>;

  admitTurnAtomic(input: {
    turnId: string;
    conversationId: string;
    accountId: string;
    listingId: string;
    idempotencyKey: string;
    inputHmacBuffer: Buffer;
    tier: TurnTier;
    locale: Locale;
    dossierVersion: number;
    userTextRedacted: string;
    reserveMessage: boolean;
    holdTtlSeconds?: number;
  }): Promise<AdmitTurnResult>;

  commitTurnAtomic(input: {
    turnId: string;
    accountId: string;
    listingId: string;
    holdId: string | null;
    expectedDossierVersion: number;
    expectedConsentSeq: number;
    gateOutcome: TurnGateOutcome;
    canonicalText: string;
    assistantText: string;
    parts: readonly ChatMessagePart[];
    effects: readonly HostEffect[];
    usageEventId: string | null;
    costMicroUsd: number | null;
    chargeMessage: boolean;
  }): Promise<CommitTurnResult>;

  failOrFallbackTurnAtomic(input: {
    turnId: string;
    accountId: string;
    holdId: string | null;
    targetStatus: "failed" | "fallback";
    assistantText: string | null;
    parts: readonly ChatMessagePart[] | null;
    effects: readonly HostEffect[] | null;
    failureReason: string;
    usageEventId: string | null;
    costMicroUsd: number | null;
  }): Promise<ConversationTurnRecord | null>;

  /** Optional direct account status check for route auth bridge. */
  findAccountByAuthUserId?(
    authUserId: string,
  ): Promise<{ id: string; status: "pending" | "verified" | "suspended" } | null>;
}

export interface TurnDbRow<TEffect = HostEffect> {
  expired?: boolean;
  id: string;
  conversation_id: string;
  account_id: string;
  listing_id: string | null;
  conv_draft_id?: string | null;
  idempotency_key: string;
  input_hmac: Buffer;
  tier: TurnTier;
  status: "admitted" | "committed" | "failed" | "fallback";
  gate_outcome: TurnGateOutcome | null;
  locale: Locale;
  dossier_version: number | null;
  charged: boolean;
  user_text_redacted: string | null;
  canonical_text: string | null;
  assistant_text: string | null;
  parts_json: ChatMessagePart[] | null;
  effects_json: TEffect[] | null;
  entitlement_hold_id: string | null;
  usage_event_id: string | null;
  cost_microusd: string | number | null;
  failure_reason: string | null;
  created_at: Date | string;
  committed_at: Date | string | null;
}

interface ConversationDbRow {
  id: string;
  account_id: string;
  listing_id: string | null;
  draft_id: string | null;
  surface: TurnSurface;
  skill: TurnSkillId;
  locale: Locale;
  created_at: Date | string;
  updated_at: Date | string;
  last_turn_at: Date | string | null;
}

export function toIso(val: Date | string | null): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapConversationRow(row: ConversationDbRow): ConversationRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    listingId: row.listing_id,
    draftId: row.draft_id,
    surface: row.surface,
    skill: row.skill,
    locale: row.locale,
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
    lastTurnAt: toIso(row.last_turn_at),
  };
}

export function mapTurnRow<TEffect = HostEffect>(row: TurnDbRow<TEffect>) {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    accountId: row.account_id,
    listingId: row.listing_id,
    idempotencyKey: row.idempotency_key,
    expired: row.expired,
    inputHmacHex: Buffer.isBuffer(row.input_hmac)
      ? row.input_hmac.toString("hex")
      : String(row.input_hmac),
    tier: row.tier,
    status: row.status,
    gateOutcome: row.gate_outcome,
    locale: row.locale,
    dossierVersion: row.dossier_version,
    charged: Boolean(row.charged),
    userTextRedacted: row.user_text_redacted,
    canonicalText: row.canonical_text,
    assistantText: row.assistant_text,
    partsJson: row.parts_json,
    effectsJson: row.effects_json,
    entitlementHoldId: row.entitlement_hold_id,
    usageEventId: row.usage_event_id,
    costMicroUsd:
      row.cost_microusd === null || row.cost_microusd === undefined
        ? null
        : Number(row.cost_microusd),
    failureReason: row.failure_reason,
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    committedAt: toIso(row.committed_at),
  };
}

export async function checkConsentWithClient(
  client: Pool | PoolClient,
  accountId: string,
): Promise<ConsentCheckResult> {
  const res = await client.query<{
    purpose: string;
    action: "grant" | "withdraw";
    seq: string | number;
  }>(
    `SELECT DISTINCT ON (purpose) purpose, action, seq
       FROM public.consent_receipts
      WHERE app_id = $1
        AND account_id = $2::uuid
        AND purpose IN ($3, $4)
      ORDER BY purpose, seq DESC`,
    [MIRA_APP_ID, accountId, CORE_CONSENT_PURPOSE, MIRA_CHAT_CONSENT_PURPOSE],
  );

  if (res.rows.length === 0) {
    return { active: false, latestSeq: 0, reason: "missing_consent" };
  }

  let maxSeq = 0;
  let hasGrant = false;
  for (const row of res.rows) {
    const seqNum = Number(row.seq);
    if (seqNum > maxSeq) maxSeq = seqNum;
    if (row.action === "withdraw") {
      return { active: false, latestSeq: maxSeq, reason: "withdrawn" };
    }
    if (row.action === "grant") hasGrant = true;
  }

  return hasGrant
    ? { active: true, latestSeq: maxSeq }
    : { active: false, latestSeq: maxSeq, reason: "missing_consent" };
}

/**
 * Helper to record a consent grant or withdrawal receipt into `public.consent_receipts`.
 */
export async function recordConsentReceipt(
  db: Pool | PoolClient,
  input: {
    readonly accountId: string;
    readonly purpose?: "core" | "mira_chat";
    readonly action: "grant" | "withdraw";
    readonly changeId?: string;
    readonly noticeVersion?: string;
    readonly noticeDigest?: string;
  },
): Promise<{ seq: number }> {
  const purpose = input.purpose ?? MIRA_CHAT_CONSENT_PURPOSE;
  const changeId = input.changeId ?? `chg_${randomUUID()}`;
  const noticeVersion = input.noticeVersion ?? "mirasa-chat/1";
  const noticeDigest =
    input.noticeDigest ??
    "0000000000000000000000000000000000000000000000000000000000000001";
  const res = await db.query<{ seq: string | number }>(
    `INSERT INTO public.consent_receipts (
       app_id, account_id, change_id, purpose, action,
       notice_version, notice_digest, receipt
     )
     VALUES ($1, $2::uuid, $3, $4, $5, $6, $7, $8::jsonb)
     RETURNING seq`,
    [
      MIRA_APP_ID,
      input.accountId,
      changeId,
      purpose,
      input.action,
      noticeVersion,
      noticeDigest,
      JSON.stringify({
        purpose,
        action: input.action,
        noticeVersion,
        recordedAt: new Date().toISOString(),
      }),
    ],
  );
  return { seq: Number(res.rows[0]?.seq ?? 0) };
}

export async function getOrCreateScopedConversation(
  pool: Pool,
  input: {
    conversationId?: string;
    initialId?: string;
    accountId: string;
    listingId: string | null;
    draftId: string | null;
    surface: TurnSurface;
    skill: TurnSkillId;
    locale: Locale;
    requireSkillMatch?: boolean;
  },
): Promise<
  | { ok: true; conversation: ConversationRecord }
  | { ok: false; reason: "forbidden" | "not_found" }
> {
  if (input.conversationId) {
    const res = await pool.query<ConversationDbRow>(
      `SELECT id, account_id, listing_id, draft_id, surface, skill, locale,
              created_at, updated_at, last_turn_at
         FROM public.conversations
        WHERE id = $1::uuid
        LIMIT 1`,
      [input.conversationId],
    );
    const row = res.rows[0];
    if (!row) return { ok: false, reason: "not_found" };
    if (
      row.account_id !== input.accountId ||
      row.listing_id !== input.listingId ||
      row.draft_id !== input.draftId ||
      row.surface !== input.surface ||
      (input.requireSkillMatch && row.skill !== input.skill)
    ) {
      return { ok: false, reason: "forbidden" };
    }
    return { ok: true, conversation: mapConversationRow(row) };
  }

  const ins = await pool.query<ConversationDbRow>(
    `INSERT INTO public.conversations (id, account_id, listing_id, draft_id, surface, skill, locale)
     VALUES (coalesce($7::uuid, gen_random_uuid()), $1::uuid, $2::uuid, $3::uuid, $4, $5, $6)
     ON CONFLICT (id) DO UPDATE SET id = excluded.id
     RETURNING id, account_id, listing_id, draft_id, surface, skill, locale,
               created_at, updated_at, last_turn_at`,
    [
      input.accountId,
      input.listingId,
      input.draftId,
      input.surface,
      input.skill,
      input.locale,
      input.initialId,
    ],
  );
  return { ok: true, conversation: mapConversationRow(ins.rows[0]) };
}

export async function getRecentVerifiedHistoryRows(
  pool: Pool,
  conversationId: string,
  limit: number,
): Promise<HistoryTurnPair[]> {
  const safeLimit = Math.max(0, Math.min(limit, 6));
  if (safeLimit === 0) return [];
  const res = await pool.query<{
    user_text_redacted: string | null;
    canonical_text: string | null;
  }>(
    `SELECT user_text_redacted, canonical_text
       FROM public.chat_turn_history_v
      WHERE conversation_id = $1::uuid
        AND status = 'committed'
        AND user_text_redacted IS NOT NULL
        AND canonical_text IS NOT NULL
      ORDER BY created_at DESC
      LIMIT $2`,
    [conversationId, safeLimit],
  );
  return res.rows.reverse().map((r) => ({
    userTextRedacted: r.user_text_redacted!,
    canonicalText: r.canonical_text!,
  }));
}

export async function findAccountByAuthUserIdRow(
  pool: Pool,
  authUserId: string,
): Promise<{ id: string; status: "pending" | "verified" | "suspended" } | null> {
  const res = await pool.query<{
    id: string;
    status: "pending" | "verified" | "suspended";
  }>(
    `SELECT id, status FROM public.accounts WHERE auth_user_id = $1 LIMIT 1`,
    [authUserId],
  );
  return res.rows[0] ?? null;
}

export async function admitTurnTx<TEffect, TTurn>(
  pool: Pool,
  input: {
    turnId: string;
    conversationId: string;
    accountId: string;
    listingId: string | null;
    idempotencyKey: string;
    inputHmacBuffer: Buffer;
    tier: TurnTier;
    locale: Locale;
    dossierVersion: number | null;
    userTextRedacted: string;
    reserveMessage: boolean;
    holdTtlSeconds?: number;
  },
  hooks: {
    findExisting: (client: Pool | PoolClient) => Promise<TTurn | null>;
    mapInserted: (row: TurnDbRow<TEffect>) => TTurn;
  },
): Promise<
  | { kind: "admitted"; turn: TTurn; holdId: string | null; messagesRemaining: number }
  | { kind: "existing"; turn: TTurn }
  | { kind: "quota_exhausted"; available: number }
  | { kind: "account_ineligible" }
  | { kind: "consent_required" }
> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    const accRes = await client.query<{ status: string }>(
      `SELECT status FROM public.accounts WHERE id = $1::uuid LIMIT 1`,
      [input.accountId],
    );
    if (!accRes.rows[0] || accRes.rows[0].status !== "verified") {
      await client.query("ROLLBACK");
      return { kind: "account_ineligible" };
    }

    const consent = await checkConsentWithClient(client, input.accountId);
    if (!consent.active) {
      await client.query("ROLLBACK");
      return { kind: "consent_required" };
    }

    // Serialize duplicate requests before checking replay and reserving a hold.
    await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.idempotencyKey]);
    const existing = await hooks.findExisting(client);
    if (existing) {
      await client.query("ROLLBACK");
      return { kind: "existing", turn: existing };
    }

    let holdId: string | null = null;
    let messagesRemaining = 0;

    if (input.reserveMessage) {
      // Lock order #1: B1 SECURITY DEFINER locks accounts row FOR NO KEY UPDATE first
      const reserveRes = await reserveEntitlement(
        {
          accountId: input.accountId,
          kind: "chat_message",
          scopeKey: chatTurnScope(input.turnId),
          ttlSeconds: input.holdTtlSeconds ?? 120,
        },
        { db: client },
      );

      if (reserveRes.kind === "refused") {
        await client.query("ROLLBACK");
        if (reserveRes.reason === "account_ineligible") {
          return { kind: "account_ineligible" };
        }
        return { kind: "quota_exhausted", available: reserveRes.available ?? 0 };
      }

      holdId = reserveRes.hold.holdId;
      messagesRemaining = reserveRes.availableAfter;
    }

    const insertRes = await client.query<TurnDbRow<TEffect>>(
      `INSERT INTO public.conversation_turns (
         id, conversation_id, account_id, listing_id, idempotency_key,
         input_hmac, tier, status, locale, dossier_version,
         user_text_redacted, entitlement_hold_id
       )
       VALUES (
         $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5,
         $6, $7, 'admitted', $8, $9,
         $10, $11::uuid
       )
       RETURNING *`,
      [
        input.turnId,
        input.conversationId,
        input.accountId,
        input.listingId,
        input.idempotencyKey,
        input.inputHmacBuffer,
        input.tier,
        input.locale,
        input.dossierVersion,
        input.userTextRedacted,
        holdId,
      ],
    );

    await client.query("COMMIT");
    return {
      kind: "admitted",
      turn: hooks.mapInserted(insertRes.rows[0]),
      holdId,
      messagesRemaining,
    };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    const pgCode =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (pgCode === "23505") {
      const existing = await hooks.findExisting(pool);
      if (existing) return { kind: "existing", turn: existing };
    }
    throw err;
  } finally {
    client.release();
  }
}

export async function commitTurnTx<TEffect, TTurn, TScopeReason extends string>(
  pool: Pool,
  input: {
    turnId: string;
    accountId: string;
    holdId: string | null;
    expectedConsentSeq: number;
    gateOutcome: TurnGateOutcome;
    canonicalText: string;
    assistantText: string;
    parts: readonly ChatMessagePart[];
    effects: readonly TEffect[];
    usageEventId: string | null;
    costMicroUsd: number | null;
    chargeMessage: boolean;
  },
  verifyScope: (client: PoolClient) => Promise<TScopeReason | null>,
  mapUpdated: (row: TurnDbRow<TEffect>) => TTurn,
): Promise<
  | { kind: "committed"; turn: TTurn }
  | {
      kind: "aborted_conflict";
      reason: "consent_withdrawn" | "hold_expired" | "turn_not_admitted" | TScopeReason;
    }
> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    // Lock order #1: settle hold FIRST via B1 SECURITY DEFINER (locks accounts row first).
    if (input.chargeMessage && input.holdId) {
      const settleRes = await settleEntitlement(
        { accountId: input.accountId, holdId: input.holdId },
        { db: client },
      );
      if (settleRes.kind === "refused") {
        await client.query("ROLLBACK");
        return { kind: "aborted_conflict", reason: "hold_expired" };
      }
    }

    const consent = await checkConsentWithClient(client, input.accountId);
    if (!consent.active || consent.latestSeq !== input.expectedConsentSeq) {
      await client.query("ROLLBACK");
      return { kind: "aborted_conflict", reason: "consent_withdrawn" };
    }

    const scopeFailure = await verifyScope(client);
    if (scopeFailure) {
      await client.query("ROLLBACK");
      return { kind: "aborted_conflict", reason: scopeFailure };
    }

    const turnCheck = await client.query<{ status: string }>(
      `SELECT status FROM public.conversation_turns WHERE id = $1::uuid FOR UPDATE`,
      [input.turnId],
    );
    if (!turnCheck.rows[0] || turnCheck.rows[0].status !== "admitted") {
      await client.query("ROLLBACK");
      return { kind: "aborted_conflict", reason: "turn_not_admitted" };
    }

    const updated = await client.query<TurnDbRow<TEffect>>(
      `UPDATE public.conversation_turns
          SET status = 'committed',
              gate_outcome = $2,
              charged = $3,
              canonical_text = $4,
              assistant_text = $5,
              parts_json = $6::jsonb,
              effects_json = $7::jsonb,
              usage_event_id = $8::uuid,
              cost_microusd = $9::bigint,
              committed_at = now()
        WHERE id = $1::uuid
          AND status = 'admitted'
        RETURNING *`,
      [
        input.turnId,
        input.gateOutcome,
        Boolean(input.chargeMessage && input.holdId),
        input.canonicalText,
        input.assistantText,
        JSON.stringify(input.parts),
        JSON.stringify(input.effects),
        input.usageEventId,
        input.costMicroUsd,
      ],
    );

    await client.query(
      `UPDATE public.conversations
          SET updated_at = now(),
              last_turn_at = now()
        WHERE id = $1::uuid`,
      [updated.rows[0].conversation_id],
    );

    await client.query("COMMIT");
    return { kind: "committed", turn: mapUpdated(updated.rows[0]) };
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

export async function failOrFallbackTurnTx<TEffect, TTurn>(
  pool: Pool,
  input: {
    turnId: string;
    accountId: string;
    holdId: string | null;
    targetStatus: "failed" | "fallback";
    assistantText: string | null;
    parts: readonly ChatMessagePart[] | null;
    effects: readonly TEffect[] | null;
    failureReason: string;
    usageEventId: string | null;
    costMicroUsd: number | null;
  },
  mapUpdated: (row: TurnDbRow<TEffect>) => TTurn,
): Promise<TTurn | null> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");

    if (input.holdId) {
      await releaseEntitlement(
        {
          accountId: input.accountId,
          holdId: input.holdId,
          reason:
            input.failureReason.replace(/[^a-z0-9_]/gi, "_").slice(0, 64) ||
            "turn_failed",
        },
        { db: client },
      );
    }

    const updated = await client.query<TurnDbRow<TEffect>>(
      `UPDATE public.conversation_turns
          SET status = $2,
              gate_outcome = CASE WHEN $2 = 'fallback' THEN 'fallback' ELSE gate_outcome END,
              charged = false,
              assistant_text = $3,
              parts_json = $4::jsonb,
              effects_json = $5::jsonb,
              failure_reason = $6,
              usage_event_id = $7::uuid,
              cost_microusd = $8::bigint,
              committed_at = now()
        WHERE id = $1::uuid
          AND status = 'admitted'
        RETURNING *`,
      [
        input.turnId,
        input.targetStatus,
        input.assistantText,
        input.parts ? JSON.stringify(input.parts) : null,
        input.effects ? JSON.stringify(input.effects) : null,
        input.failureReason,
        input.usageEventId,
        input.costMicroUsd,
      ],
    );

    await client.query("COMMIT");
    return updated.rows[0] ? mapUpdated(updated.rows[0]) : null;
  } catch (err) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw err;
  } finally {
    client.release();
  }
}

/**
 * PostgreSQL TurnStore backed by `mirasa_app` role pool.
 * Strictly respects B1's lock order: calls B1's SECURITY DEFINER hold functions
 * (which lock `accounts FOR NO KEY UPDATE`) BEFORE mutating `conversation_turns`.
 */
export function createPgTurnStore(explicitPool?: Pool): TurnStore {
  const resolvePool = (): Pool => {
    const p = explicitPool ?? getPool("app");
    if (!p) {
      throw new Error("createPgTurnStore: app database pool is not configured.");
    }
    return p;
  };

  const findTurnByKey = async (
    db: Pool | PoolClient,
    idempotencyKey: string,
  ): Promise<ConversationTurnRecord | null> => {
    const res = await db.query<TurnDbRow>(
      `SELECT * FROM public.chat_turn_history_v WHERE idempotency_key = $1 LIMIT 1`,
      [idempotencyKey],
    );
    return res.rows[0] ? mapTurnRow(res.rows[0]) : null;
  };

  return {
    async loadPublicListing(input) {
      const pool = resolvePool();
      if (!input.listingId && !input.slug) return null;

      const res = await pool.query<{
        id: string;
        slug: string;
        status: "published";
        dossier_version: number;
        unit_precision: ListingDossierV1["unit_precision"];
        dossier_body: ListingDossierV1;
      }>(
        input.listingId
          ? `SELECT id, slug, status, dossier_version, unit_precision, dossier_body
               FROM public.public_listings_view
              WHERE id = public.asset_route_resolve($1::text)
              LIMIT 1`
          : `SELECT id, slug, status, dossier_version, unit_precision, dossier_body
               FROM public.public_listings_view
              WHERE slug = $1
              LIMIT 1`,
        [input.listingId ?? input.slug],
      );

      const row = res.rows[0];
      if (!row) return null;
      const listing = toPublicListing(
        row.slug,
        {
          dossier: row.dossier_body,
          unitPrecision:
            row.unit_precision === "building_only" ? "hidden" : row.unit_precision,
        },
        "postgres",
      );
      if (!listing) return null;
      return {
        listingId: row.id,
        slug: row.slug,
        status: row.status,
        dossierVersion: row.dossier_version,
        unitPrecision: listing.dossier.unit_precision,
        dossier: listing.dossier as unknown as ListingDossierV1,
      };
    },

    getOrCreateConversation(input) {
      return getOrCreateScopedConversation(resolvePool(), {
        ...input,
        draftId: null,
      });
    },

    checkAccountConsent(accountId) {
      return checkConsentWithClient(resolvePool(), accountId);
    },

    findTurnByIdempotencyKey(idempotencyKey) {
      return findTurnByKey(resolvePool(), idempotencyKey);
    },

    getRecentVerifiedHistory(conversationId, limit) {
      return getRecentVerifiedHistoryRows(resolvePool(), conversationId, limit);
    },

    admitTurnAtomic(input) {
      return admitTurnTx<HostEffect, ConversationTurnRecord>(resolvePool(), input, {
        findExisting: (db) => findTurnByKey(db, input.idempotencyKey),
        mapInserted: mapTurnRow,
      });
    },

    commitTurnAtomic(input) {
      return commitTurnTx(
        resolvePool(),
        input,
        async (client) => {
          const listRes = await client.query<{ dossier_version: number }>(
            `SELECT dossier_version
               FROM public.public_listings_view
              WHERE id = $1::uuid
              LIMIT 1`,
            [input.listingId],
          );
          if (!listRes.rows[0]) return "listing_unavailable";
          if (listRes.rows[0].dossier_version !== input.expectedDossierVersion) {
            return "stale_dossier_version";
          }
          return null;
        },
        mapTurnRow,
      );
    },

    failOrFallbackTurnAtomic(input) {
      return failOrFallbackTurnTx(resolvePool(), input, mapTurnRow);
    },

    findAccountByAuthUserId(authUserId) {
      return findAccountByAuthUserIdRow(resolvePool(), authUserId);
    },
  };
}
