import { closeExpiredDraft } from "@/lib/retention/fence";
import { randomUUID } from "node:crypto";
import type { Pool, QueryResultRow } from "pg";
import { requirePool, type DbRole } from "@/lib/db/pool";
import type {
  DraftStatus,
  MediaAssetStatus,
  MediaKind,
} from "@/lib/uploads";
import type { ListerKind, TourJobStatus } from "./schema";

export interface IntakeAccountRecord {
  readonly id: string;
  readonly status: string;
  readonly role: string;
  readonly listerKind: ListerKind | null;
}

export interface IntakeDraftRecord {
  readonly id: string;
  readonly accountId: string;
  readonly status: DraftStatus;
  readonly payloadJson: Record<string, unknown>;
  readonly totalBytes: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface IntakeMediaAssetRecord {
  readonly id: string;
  readonly draftId: string;
  readonly accountId: string;
  readonly kind: MediaKind;
  readonly s3Key: string;
  readonly originalFilename: string | null;
  readonly declaredMime: string | null;
  readonly detectedMime: string | null;
  readonly sizeBytes: number;
  readonly sha256: string | null;
  readonly status: MediaAssetStatus;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export interface TourJobSummaryRecord {
  readonly id: string;
  readonly draftId: string;
  readonly accountId: string;
  readonly listingId: string | null;
  readonly status: TourJobStatus;
  readonly revision: number;
  readonly entitlementHoldId: string;
  readonly frozenBundleSha256: string;
  readonly rightsAttestedAt: string;
  readonly stateReason: string | null;
  readonly acceptedAt: string | null;
  readonly publishedAt: string | null;
  readonly closedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface SubmitTourJobInput {
  readonly accountId: string;
  readonly draftId: string;
  readonly idempotencyKey: string;
  readonly frozenBundleJson: Record<string, unknown>;
  readonly frozenBundleSha256: string;
  readonly rightsAttested: boolean;
}

export type SubmitTourJobSqlOutcome =
  | "submitted"
  | "replayed"
  | "rights_not_attested"
  | "account_ineligible"
  | "draft_not_found"
  | "forbidden"
  | "draft_not_open"
  | "active_job_exists"
  | "insufficient_credits"
  | "idempotency_conflict"
  | "credit_conflict";

export interface SubmitTourJobResult {
  readonly outcome: SubmitTourJobSqlOutcome;
  readonly replayed: boolean;
  readonly jobId: string | null;
  readonly jobStatus: TourJobStatus | null;
  readonly revision: number | null;
  readonly entitlementHoldId: string | null;
  readonly availableCredits: number | null;
}

export interface IntakeStore {
  findAccountByAuthUserId(
    authUserId: string,
  ): Promise<IntakeAccountRecord | null>;
  findAccountById(accountId: string): Promise<IntakeAccountRecord | null>;
  getOrCreateOpenDraft(
    accountId: string,
    defaultPayload?: Record<string, unknown>,
  ): Promise<IntakeDraftRecord>;
  getDraftWithAssets(draftId: string): Promise<{
    draft: IntakeDraftRecord;
    assets: IntakeMediaAssetRecord[];
  } | null>;
  updateDraftPayload(input: {
    draftId: string;
    accountId: string;
    payloadJson: Record<string, unknown>;
  }): Promise<IntakeDraftRecord | null>;
  submitTourJob(input: SubmitTourJobInput): Promise<SubmitTourJobResult>;
  listJobsByAccount(accountId: string): Promise<TourJobSummaryRecord[]>;
}

interface AccountRow extends QueryResultRow {
  id: string;
  status: string;
  role: string;
  lister_kind: ListerKind | null;
}

interface DraftRow extends QueryResultRow {
  id: string;
  account_id: string;
  status: DraftStatus;
  payload_json: Record<string, unknown> | null;
  total_bytes: string | number;
  created_at: Date | string;
  updated_at: Date | string;
}

interface AssetRow extends QueryResultRow {
  id: string;
  draft_id: string;
  account_id: string;
  kind: MediaKind;
  s3_key: string;
  original_filename: string | null;
  declared_mime: string | null;
  detected_mime: string | null;
  size_bytes: string | number;
  sha256: string | null;
  status: MediaAssetStatus;
  created_at: Date | string;
  completed_at: Date | string | null;
}

interface JobRow extends QueryResultRow {
  id: string;
  draft_id: string;
  account_id: string;
  listing_id: string | null;
  status: TourJobStatus;
  revision: number;
  entitlement_hold_id: string;
  frozen_bundle_sha256: string;
  rights_attested_at: Date | string;
  state_reason: string | null;
  accepted_at: Date | string | null;
  published_at: Date | string | null;
  closed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
}

interface SubmitSqlRow extends QueryResultRow {
  outcome: SubmitTourJobSqlOutcome;
  replayed: boolean;
  job_id: string | null;
  job_status: TourJobStatus | null;
  revision: number | null;
  entitlement_hold_id: string | null;
  available_credits: number | null;
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

function mapAccountRow(row: AccountRow): IntakeAccountRecord {
  return {
    id: String(row.id),
    status: String(row.status),
    role: String(row.role),
    listerKind: row.lister_kind ?? null,
  };
}

function mapDraftRow(row: DraftRow): IntakeDraftRecord {
  return {
    id: String(row.id),
    accountId: String(row.account_id),
    status: row.status,
    payloadJson: row.payload_json ?? {},
    totalBytes: Number(row.total_bytes),
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
  };
}

function mapAssetRow(row: AssetRow): IntakeMediaAssetRecord {
  return {
    id: String(row.id),
    draftId: String(row.draft_id),
    accountId: String(row.account_id),
    kind: row.kind,
    s3Key: String(row.s3_key),
    originalFilename: row.original_filename,
    declaredMime: row.declared_mime,
    detectedMime: row.detected_mime,
    sizeBytes: Number(row.size_bytes),
    sha256: row.sha256,
    status: row.status,
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    completedAt: toIso(row.completed_at),
  };
}

function mapJobRow(row: JobRow): TourJobSummaryRecord {
  return {
    id: String(row.id),
    draftId: String(row.draft_id),
    accountId: String(row.account_id),
    listingId: row.listing_id ? String(row.listing_id) : null,
    status: row.status,
    revision: Number(row.revision),
    entitlementHoldId: String(row.entitlement_hold_id),
    frozenBundleSha256: String(row.frozen_bundle_sha256),
    rightsAttestedAt: toIso(row.rights_attested_at) ?? new Date().toISOString(),
    stateReason: row.state_reason,
    acceptedAt: toIso(row.accepted_at),
    publishedAt: toIso(row.published_at),
    closedAt: toIso(row.closed_at),
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
  };
}

function isPgUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as { code?: unknown }).code === "23505"
  );
}

/**
 * PostgreSQL-backed `IntakeStore` running strictly under the least-privilege
 * `mirasa_app` role (reads `tour_jobs`, calls `tour_job_submit()`, zero direct
 * writes on `tour_jobs` or `tour_job_events`).
 */
export function createPgIntakeStore(
  options: { pool?: Pool; role?: DbRole } = {},
): IntakeStore {
  const getPoolForStore = (): Pool =>
    options.pool ?? requirePool(options.role ?? "app");

  return {
    async findAccountByAuthUserId(
      authUserId: string,
    ): Promise<IntakeAccountRecord | null> {
      const res = await getPoolForStore().query<AccountRow>(
        `SELECT id, status, role, lister_kind
           FROM public.accounts
          WHERE auth_user_id = $1
          LIMIT 1`,
        [authUserId],
      );
      return res.rows[0] ? mapAccountRow(res.rows[0]) : null;
    },

    async findAccountById(
      accountId: string,
    ): Promise<IntakeAccountRecord | null> {
      const res = await getPoolForStore().query<AccountRow>(
        `SELECT id, status, role, lister_kind
           FROM public.accounts
          WHERE id = $1::uuid
          LIMIT 1`,
        [accountId],
      );
      return res.rows[0] ? mapAccountRow(res.rows[0]) : null;
    },

    async getOrCreateOpenDraft(
      accountId: string,
      defaultPayload: Record<string, unknown> = {},
    ): Promise<IntakeDraftRecord> {
      const pool = getPoolForStore();
      await closeExpiredDraft(pool, accountId);

      const existing = await pool.query<DraftRow>(
        `SELECT id, account_id, status, payload_json, total_bytes, created_at, updated_at
           FROM public.draft_access_v
          WHERE account_id = $1::uuid
            AND status = 'open'
          LIMIT 1`,
        [accountId],
      );
      if (existing.rows[0]) {
        return mapDraftRow(existing.rows[0]);
      }

      try {
        const inserted = await pool.query<DraftRow>(
          `INSERT INTO public.listing_drafts (account_id, status, payload_json, total_bytes)
           VALUES ($1::uuid, 'open', $2::jsonb, 0)
           RETURNING id, account_id, status, payload_json, total_bytes, created_at, updated_at`,
          [accountId, JSON.stringify(defaultPayload)],
        );
        return mapDraftRow(inserted.rows[0]);
      } catch (error) {
        if (!isPgUniqueViolation(error)) {
          throw error;
        }
        const retry = await pool.query<DraftRow>(
          `SELECT id, account_id, status, payload_json, total_bytes, created_at, updated_at
             FROM public.draft_access_v
            WHERE account_id = $1::uuid
              AND status = 'open'
            LIMIT 1`,
          [accountId],
        );
        if (retry.rows[0]) {
          return mapDraftRow(retry.rows[0]);
        }
        throw error;
      }
    },

    async getDraftWithAssets(draftId: string): Promise<{
      draft: IntakeDraftRecord;
      assets: IntakeMediaAssetRecord[];
    } | null> {
      const pool = getPoolForStore();
      const [draftRes, assetsRes] = await Promise.all([
        pool.query<DraftRow>(
          `SELECT id, account_id, status, payload_json, total_bytes, created_at, updated_at
             FROM public.draft_access_v
            WHERE id = $1::uuid
            LIMIT 1`,
          [draftId],
        ),
        pool.query<AssetRow>(
          `SELECT id, draft_id, account_id, kind, s3_key, original_filename,
                  declared_mime, detected_mime, size_bytes, sha256, status,
                  created_at, completed_at
             FROM public.media_assets
            WHERE draft_id = $1::uuid
              AND status <> 'deleted'
              AND NOT EXISTS (SELECT 1 FROM public.expired_drafts_v WHERE draft_id = $1::uuid)
            ORDER BY created_at ASC, id ASC`,
          [draftId],
        ),
      ]);
      const draftRow = draftRes.rows[0];
      if (!draftRow) return null;

      return {
        draft: mapDraftRow(draftRow),
        assets: assetsRes.rows.map(mapAssetRow),
      };
    },

    async updateDraftPayload(input: {
      draftId: string;
      accountId: string;
      payloadJson: Record<string, unknown>;
    }): Promise<IntakeDraftRecord | null> {
      const res = await getPoolForStore().query<DraftRow>(
        `UPDATE public.listing_drafts
            SET payload_json = $3::jsonb,
                updated_at = now()
          WHERE id = $1::uuid
            AND account_id = $2::uuid
            AND status = 'open'
         RETURNING id, account_id, status, payload_json, total_bytes, created_at, updated_at`,
        [input.draftId, input.accountId, JSON.stringify(input.payloadJson)],
      );
      return res.rows[0] ? mapDraftRow(res.rows[0]) : null;
    },

    async submitTourJob(
      input: SubmitTourJobInput,
    ): Promise<SubmitTourJobResult> {
      const res = await getPoolForStore().query<SubmitSqlRow>(
        `SELECT outcome, replayed, job_id, job_status, revision,
                entitlement_hold_id, available_credits
           FROM public.tour_job_submit(
             $1::uuid,
             $2::uuid,
             $3::text,
             $4::jsonb,
             $5::text,
             $6::boolean
           )`,
        [
          input.accountId,
          input.draftId,
          input.idempotencyKey,
          JSON.stringify(input.frozenBundleJson),
          input.frozenBundleSha256,
          input.rightsAttested,
        ],
      );
      const row = res.rows[0];
      if (!row) {
        throw new Error("tour_job_submit returned no rows");
      }
      return {
        outcome: row.outcome,
        replayed: Boolean(row.replayed),
        jobId: row.job_id ? String(row.job_id) : null,
        jobStatus: row.job_status ?? null,
        revision: row.revision !== null ? Number(row.revision) : null,
        entitlementHoldId: row.entitlement_hold_id
          ? String(row.entitlement_hold_id)
          : null,
        availableCredits:
          row.available_credits !== null ? Number(row.available_credits) : null,
      };
    },

    async listJobsByAccount(accountId: string): Promise<TourJobSummaryRecord[]> {
      const res = await getPoolForStore().query<JobRow>(
        `SELECT id, draft_id, account_id, listing_id, status, revision,
                entitlement_hold_id, frozen_bundle_sha256, rights_attested_at,
                state_reason, accepted_at, published_at, closed_at,
                created_at, updated_at
           FROM public.tour_jobs
          WHERE account_id = $1::uuid
          ORDER BY created_at DESC, id DESC`,
        [accountId],
      );
      return res.rows.map(mapJobRow);
    },
  };
}

/**
 * In-memory `IntakeStore` for fast offline unit tests.
 */
export function createInMemoryIntakeStore() {
  const accounts = new Map<
    string,
    IntakeAccountRecord & { authUserId?: string; tourCredits: number }
  >();
  const drafts = new Map<string, IntakeDraftRecord>();
  const assets = new Map<string, IntakeMediaAssetRecord>();
  const jobs = new Map<string, TourJobSummaryRecord & { idempotencyKey: string }>();

  const store: IntakeStore & {
    seedAccount(account: {
      id: string;
      status?: string;
      role?: string;
      listerKind?: ListerKind | null;
      authUserId?: string;
      tourCredits?: number;
    }): void;
    seedAsset(asset: IntakeMediaAssetRecord): void;
    getAccountCredits(accountId: string): number;
  } = {
    seedAccount(account) {
      accounts.set(account.id, {
        id: account.id,
        status: account.status ?? "verified",
        role: account.role ?? "lister",
        listerKind: account.listerKind ?? "broker",
        authUserId: account.authUserId,
        tourCredits: account.tourCredits ?? 1,
      });
    },

    seedAsset(asset) {
      assets.set(asset.id, asset);
    },

    getAccountCredits(accountId: string): number {
      return accounts.get(accountId)?.tourCredits ?? 0;
    },

    async findAccountByAuthUserId(authUserId) {
      for (const acc of accounts.values()) {
        if (acc.authUserId === authUserId) {
          return {
            id: acc.id,
            status: acc.status,
            role: acc.role,
            listerKind: acc.listerKind,
          };
        }
      }
      return null;
    },

    async findAccountById(accountId) {
      const acc = accounts.get(accountId);
      if (!acc) return null;
      return {
        id: acc.id,
        status: acc.status,
        role: acc.role,
        listerKind: acc.listerKind,
      };
    },

    async getOrCreateOpenDraft(accountId, defaultPayload = {}) {
      for (const d of drafts.values()) {
        if (d.accountId === accountId && d.status === "open") {
          return d;
        }
      }
      const now = new Date().toISOString();
      const draft: IntakeDraftRecord = {
        id: randomUUID(),
        accountId,
        status: "open",
        payloadJson: structuredClone(defaultPayload),
        totalBytes: 0,
        createdAt: now,
        updatedAt: now,
      };
      drafts.set(draft.id, draft);
      return draft;
    },

    async getDraftWithAssets(draftId) {
      const draft = drafts.get(draftId);
      if (!draft) return null;
      const list = [...assets.values()].filter(
        (a) => a.draftId === draftId && a.status !== "deleted",
      );
      return { draft, assets: list };
    },

    async updateDraftPayload({ draftId, accountId, payloadJson }) {
      const draft = drafts.get(draftId);
      if (!draft || draft.accountId !== accountId || draft.status !== "open") {
        return null;
      }
      const updated: IntakeDraftRecord = {
        ...draft,
        payloadJson: structuredClone(payloadJson),
        updatedAt: new Date().toISOString(),
      };
      drafts.set(draftId, updated);
      return updated;
    },

    async submitTourJob(input) {
      if (!input.rightsAttested) {
        return {
          outcome: "rights_not_attested",
          replayed: false,
          jobId: null,
          jobStatus: null,
          revision: null,
          entitlementHoldId: null,
          availableCredits: null,
        };
      }
      const acc = accounts.get(input.accountId);
      if (!acc || acc.status !== "verified") {
        return {
          outcome: "account_ineligible",
          replayed: false,
          jobId: null,
          jobStatus: null,
          revision: null,
          entitlementHoldId: null,
          availableCredits: null,
        };
      }
      for (const existing of jobs.values()) {
        if (existing.idempotencyKey === input.idempotencyKey) {
          if (
            existing.accountId !== input.accountId ||
            existing.draftId !== input.draftId
          ) {
            return {
              outcome: "idempotency_conflict",
              replayed: false,
              jobId: null,
              jobStatus: null,
              revision: null,
              entitlementHoldId: null,
              availableCredits: null,
            };
          }
          return {
            outcome: "replayed",
            replayed: true,
            jobId: existing.id,
            jobStatus: existing.status,
            revision: existing.revision,
            entitlementHoldId: existing.entitlementHoldId,
            availableCredits: acc.tourCredits,
          };
        }
      }
      const draft = drafts.get(input.draftId);
      if (!draft) {
        return {
          outcome: "draft_not_found",
          replayed: false,
          jobId: null,
          jobStatus: null,
          revision: null,
          entitlementHoldId: null,
          availableCredits: null,
        };
      }
      if (draft.accountId !== input.accountId) {
        return {
          outcome: "forbidden",
          replayed: false,
          jobId: null,
          jobStatus: null,
          revision: null,
          entitlementHoldId: null,
          availableCredits: null,
        };
      }
      for (const existing of jobs.values()) {
        if (existing.draftId === input.draftId) {
          return {
            outcome: "replayed",
            replayed: true,
            jobId: existing.id,
            jobStatus: existing.status,
            revision: existing.revision,
            entitlementHoldId: existing.entitlementHoldId,
            availableCredits: acc.tourCredits,
          };
        }
      }
      if (draft.status !== "open") {
        return {
          outcome: "draft_not_open",
          replayed: false,
          jobId: null,
          jobStatus: null,
          revision: null,
          entitlementHoldId: null,
          availableCredits: null,
        };
      }
      for (const existing of jobs.values()) {
        if (
          existing.accountId === input.accountId &&
          ["submitted", "accepted", "in_progress", "needs_info", "review"].includes(
            existing.status,
          )
        ) {
          return {
            outcome: "active_job_exists",
            replayed: false,
            jobId: null,
            jobStatus: null,
            revision: null,
            entitlementHoldId: null,
            availableCredits: acc.tourCredits,
          };
        }
      }
      if (acc.tourCredits < 1) {
        return {
          outcome: "insufficient_credits",
          replayed: false,
          jobId: null,
          jobStatus: null,
          revision: null,
          entitlementHoldId: null,
          availableCredits: acc.tourCredits,
        };
      }
      acc.tourCredits -= 1;
      const now = new Date().toISOString();
      const jobId =
        typeof input.frozenBundleJson.job_id === "string"
          ? input.frozenBundleJson.job_id
          : randomUUID();
      const holdId = randomUUID();
      drafts.set(draft.id, { ...draft, status: "submitted", updatedAt: now });
      const job: TourJobSummaryRecord & { idempotencyKey: string } = {
        id: jobId,
        draftId: draft.id,
        accountId: acc.id,
        listingId: null,
        status: "submitted",
        revision: 1,
        entitlementHoldId: holdId,
        frozenBundleSha256: input.frozenBundleSha256,
        rightsAttestedAt: now,
        stateReason: null,
        acceptedAt: null,
        publishedAt: null,
        closedAt: null,
        createdAt: now,
        updatedAt: now,
        idempotencyKey: input.idempotencyKey,
      };
      jobs.set(jobId, job);
      return {
        outcome: "submitted",
        replayed: false,
        jobId,
        jobStatus: "submitted",
        revision: 1,
        entitlementHoldId: holdId,
        availableCredits: acc.tourCredits,
      };
    },

    async listJobsByAccount(accountId) {
      return [...jobs.values()]
        .filter((j) => j.accountId === accountId)
        .map(({ idempotencyKey: _ignored, ...summary }) => summary)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
    },
  };

  return store;
}
