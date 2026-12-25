import { closeExpiredDraft } from "@/lib/retention/fence";
import { randomUUID } from "node:crypto";
import type { Pool, PoolClient, QueryResultRow } from "pg";
import { requirePool, type DbRole } from "@/lib/db/pool";
import type {
  DraftStatus,
  MediaAssetStatus,
  MediaKind,
  UploadLimitsConfig,
} from "./constants";

export interface AccountRecord {
  readonly id: string;
  readonly status: string;
  readonly role: string;
}

export interface ListingDraftRecord {
  readonly id: string;
  readonly accountId: string;
  readonly status: DraftStatus;
  readonly payloadJson: Record<string, unknown>;
  readonly totalBytes: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface MediaAssetRecord {
  readonly id: string;
  readonly draftId: string;
  readonly accountId: string;
  readonly kind: MediaKind;
  readonly s3Key: string;
  readonly uploadId: string | null;
  readonly originalFilename: string | null;
  readonly declaredMime: string | null;
  readonly detectedMime: string | null;
  readonly sizeBytes: number;
  readonly sha256: string | null;
  readonly status: MediaAssetStatus;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

export interface ReserveUploadAssetInput {
  readonly assetId: string;
  readonly draftId: string;
  readonly accountId: string;
  readonly kind: MediaKind;
  readonly s3Key: string;
  readonly originalFilename: string;
  readonly declaredMime: string;
  readonly sizeBytes: number;
  readonly limits: UploadLimitsConfig;
}

export type ReserveUploadAssetResult =
  | {
      readonly ok: true;
      readonly draft: ListingDraftRecord;
      readonly asset: MediaAssetRecord;
      readonly activeDraftBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "draft_not_found"
        | "forbidden"
        | "draft_not_open"
        | "kind_limit_exceeded"
        | "draft_size_exceeded";
      readonly currentActiveBytes?: number;
      readonly currentKindCount?: number;
    };

export interface FinalizeUploadedAssetInput {
  readonly assetId: string;
  readonly draftId: string;
  readonly accountId: string;
  readonly detectedMime: string;
  readonly actualSizeBytes: number;
  readonly maxDraftBytes: number;
  readonly sha256?: string | null;
}

export type FinalizeUploadedAssetResult =
  | {
      readonly ok: true;
      readonly asset: MediaAssetRecord;
      readonly draftTotalBytes: number;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "not_found"
        | "forbidden"
        | "draft_not_open"
        | "already_completed"
        | "invalid_state"
        | "draft_size_exceeded";
      readonly asset?: MediaAssetRecord;
      readonly draftTotalBytes?: number;
    };

export interface UploadStore {
  findAccountByAuthUserId(authUserId: string): Promise<AccountRecord | null>;
  findAccountById(accountId: string): Promise<AccountRecord | null>;
  getOrCreateOpenDraft(accountId: string): Promise<ListingDraftRecord>;
  findDraftById(draftId: string): Promise<ListingDraftRecord | null>;
  getGlobalPendingUploadBytes(): Promise<number>;
  reserveUploadAsset(
    input: ReserveUploadAssetInput,
  ): Promise<ReserveUploadAssetResult>;
  attachMultipartUploadId(input: {
    assetId: string;
    accountId: string;
    uploadId: string;
  }): Promise<MediaAssetRecord | null>;
  findAssetForUpload(input: {
    assetId?: string;
    uploadId?: string;
  }): Promise<MediaAssetRecord | null>;
  markAssetTerminal(input: {
    assetId: string;
    status: "rejected" | "deleted";
  }): Promise<{ asset: MediaAssetRecord | null; draftTotalBytes: number }>;
  finalizeUploadedAsset(
    input: FinalizeUploadedAssetInput,
  ): Promise<FinalizeUploadedAssetResult>;
  listDraftWithAssets(draftId: string): Promise<{
    draft: ListingDraftRecord;
    assets: MediaAssetRecord[];
  } | null>;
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
  upload_id: string | null;
  original_filename: string | null;
  declared_mime: string | null;
  detected_mime: string | null;
  size_bytes: string | number;
  sha256: string | null;
  status: MediaAssetStatus;
  created_at: Date | string;
  completed_at: Date | string | null;
}

interface AccountRow extends QueryResultRow {
  id: string;
  status: string;
  role: string;
}

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toNumber(value: string | number | null | undefined): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") {
    const parsed = Number.parseInt(value, 10);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function mapDraftRow(row: DraftRow): ListingDraftRecord {
  return {
    id: row.id,
    accountId: row.account_id,
    status: row.status,
    payloadJson: row.payload_json ?? {},
    totalBytes: toNumber(row.total_bytes),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  };
}

function mapAssetRow(row: AssetRow): MediaAssetRecord {
  return {
    id: row.id,
    draftId: row.draft_id,
    accountId: row.account_id,
    kind: row.kind,
    s3Key: row.s3_key,
    uploadId: row.upload_id,
    originalFilename: row.original_filename,
    declaredMime: row.declared_mime,
    detectedMime: row.detected_mime,
    sizeBytes: toNumber(row.size_bytes),
    sha256: row.sha256,
    status: row.status,
    createdAt: toIsoString(row.created_at),
    completedAt: row.completed_at ? toIsoString(row.completed_at) : null,
  };
}

const DRAFT_COLUMNS =
  "id, account_id, status, payload_json, total_bytes, created_at, updated_at";

const ASSET_COLUMNS =
  "id, draft_id, account_id, kind, s3_key, upload_id, original_filename, declared_mime, detected_mime, size_bytes, sha256, status, created_at, completed_at";

async function runWithTx<T>(
  pool: Pool,
  work: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const result = await work(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

export interface PgUploadStoreOptions {
  readonly pool?: Pool;
  readonly role?: DbRole;
}

/**
 * PostgreSQL UploadStore using least-privilege `mirasa_app` role
 * (SELECT/INSERT/UPDATE on `listing_drafts` and `media_assets`; SELECT on `accounts`).
 */
export function createPgUploadStore(
  options: PgUploadStoreOptions = {},
): UploadStore {
  const getDbPool = (): Pool => options.pool ?? requirePool(options.role ?? "app");

  return {
    async findAccountByAuthUserId(authUserId: string) {
      const res = await getDbPool().query<AccountRow>(
        `SELECT id, status, role FROM public.accounts WHERE auth_user_id = $1`,
        [authUserId],
      );
      const row = res.rows[0];
      return row ? { id: row.id, status: row.status, role: row.role } : null;
    },

    async findAccountById(accountId: string) {
      const res = await getDbPool().query<AccountRow>(
        `SELECT id, status, role FROM public.accounts WHERE id = $1`,
        [accountId],
      );
      const row = res.rows[0];
      return row ? { id: row.id, status: row.status, role: row.role } : null;
    },

    async getOrCreateOpenDraft(accountId: string) {
      const pool = getDbPool();
      await closeExpiredDraft(pool, accountId);
      const inserted = await pool.query<DraftRow>(
        `INSERT INTO public.listing_drafts (account_id, status)
         VALUES ($1, 'open')
         ON CONFLICT (account_id) WHERE status = 'open' DO NOTHING
         RETURNING ${DRAFT_COLUMNS}`,
        [accountId],
      );
      if (inserted.rows[0]) {
        return mapDraftRow(inserted.rows[0]);
      }
      const existing = await pool.query<DraftRow>(
        `SELECT ${DRAFT_COLUMNS}
           FROM public.draft_access_v
          WHERE account_id = $1 AND status = 'open'`,
        [accountId],
      );
      if (!existing.rows[0]) {
        throw new Error("Failed to resolve open draft for account");
      }
      return mapDraftRow(existing.rows[0]);
    },

    async findDraftById(draftId: string) {
      const res = await getDbPool().query<DraftRow>(
        `SELECT ${DRAFT_COLUMNS} FROM public.draft_access_v WHERE id = $1`,
        [draftId],
      );
      return res.rows[0] ? mapDraftRow(res.rows[0]) : null;
    },

    async getGlobalPendingUploadBytes() {
      const res = await getDbPool().query<{ pending_bytes: string }>(
        `SELECT COALESCE(SUM(size_bytes), 0)::bigint AS pending_bytes
           FROM public.media_assets
          WHERE status = 'uploading'`,
      );
      return toNumber(res.rows[0]?.pending_bytes);
    },

    async reserveUploadAsset(input: ReserveUploadAssetInput) {
      return runWithTx(getDbPool(), async (client) => {
        const draftRes = await client.query<DraftRow>(
          `SELECT ${DRAFT_COLUMNS}
             FROM public.listing_drafts
            WHERE id = $1
              AND (status <> 'open' OR NOT EXISTS (SELECT 1 FROM public.expired_drafts_v WHERE draft_id = $1 AND class = 'R3'))
            FOR UPDATE`,
          [input.draftId],
        );
        const draftRow = draftRes.rows[0];
        if (!draftRow) {
          return { ok: false, reason: "draft_not_found" } as const;
        }
        if (draftRow.account_id !== input.accountId) {
          return { ok: false, reason: "forbidden" } as const;
        }
        if (draftRow.status !== "open") {
          return { ok: false, reason: "draft_not_open" } as const;
        }

        const statsRes = await client.query<{
          active_bytes: string;
          kind_count: string;
        }>(
          `SELECT
             COALESCE(SUM(size_bytes), 0)::bigint AS active_bytes,
             COUNT(*) FILTER (WHERE kind = $2)::int AS kind_count
           FROM public.media_assets
          WHERE draft_id = $1
            AND status IN ('uploading', 'uploaded', 'verified')`,
          [input.draftId, input.kind],
        );

        const currentActiveBytes = toNumber(statsRes.rows[0]?.active_bytes);
        const currentKindCount = toNumber(statsRes.rows[0]?.kind_count);
        const kindLimit = input.limits.perKind[input.kind];

        if (currentKindCount >= kindLimit.maxCount) {
          return {
            ok: false,
            reason: "kind_limit_exceeded",
            currentKindCount,
            currentActiveBytes,
          } as const;
        }

        if (currentActiveBytes + input.sizeBytes > input.limits.maxDraftBytes) {
          return {
            ok: false,
            reason: "draft_size_exceeded",
            currentActiveBytes,
            currentKindCount,
          } as const;
        }

        const insertRes = await client.query<AssetRow>(
          `INSERT INTO public.media_assets (
             id, draft_id, account_id, kind, s3_key,
             original_filename, declared_mime, size_bytes, status
           )
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'uploading')
           RETURNING ${ASSET_COLUMNS}`,
          [
            input.assetId,
            input.draftId,
            input.accountId,
            input.kind,
            input.s3Key,
            input.originalFilename,
            input.declaredMime,
            input.sizeBytes,
          ],
        );

        await client.query(
          `UPDATE public.listing_drafts
              SET updated_at = now()
            WHERE id = $1`,
          [input.draftId],
        );

        return {
          ok: true,
          draft: mapDraftRow(draftRow),
          asset: mapAssetRow(insertRes.rows[0]),
          activeDraftBytes: currentActiveBytes + input.sizeBytes,
        } as const;
      });
    },

    async attachMultipartUploadId(input) {
      const res = await getDbPool().query<AssetRow>(
        `UPDATE public.media_assets
            SET upload_id = $3
          WHERE id = $1
            AND account_id = $2
            AND status = 'uploading'
          RETURNING ${ASSET_COLUMNS}`,
        [input.assetId, input.accountId, input.uploadId],
      );
      return res.rows[0] ? mapAssetRow(res.rows[0]) : null;
    },

    async findAssetForUpload(input) {
      if (input.assetId) {
        const res = await getDbPool().query<AssetRow>(
          `SELECT ${ASSET_COLUMNS} FROM public.media_assets WHERE id = $1`,
          [input.assetId],
        );
        return res.rows[0] ? mapAssetRow(res.rows[0]) : null;
      }
      if (input.uploadId) {
        const res = await getDbPool().query<AssetRow>(
          `SELECT ${ASSET_COLUMNS} FROM public.media_assets WHERE upload_id = $1`,
          [input.uploadId],
        );
        return res.rows[0] ? mapAssetRow(res.rows[0]) : null;
      }
      return null;
    },

    async markAssetTerminal(input) {
      return runWithTx(getDbPool(), async (client) => {
        const assetRes = await client.query<AssetRow>(
          `SELECT ${ASSET_COLUMNS} FROM public.media_assets WHERE id = $1`,
          [input.assetId],
        );
        const existing = assetRes.rows[0];
        if (!existing) {
          return { asset: null, draftTotalBytes: 0 };
        }

        await client.query(
          `SELECT id FROM public.listing_drafts WHERE id = $1 FOR UPDATE`,
          [existing.draft_id],
        );

        const updatedRes = await client.query<AssetRow>(
          `UPDATE public.media_assets
              SET status = $2
            WHERE id = $1
            RETURNING ${ASSET_COLUMNS}`,
          [input.assetId, input.status],
        );

        const totalRes = await client.query<{ total_bytes: string }>(
          `UPDATE public.listing_drafts d
              SET total_bytes = (
                    SELECT COALESCE(SUM(m.size_bytes), 0)::bigint
                      FROM public.media_assets m
                     WHERE m.draft_id = d.id
                       AND m.status IN ('uploaded', 'verified')
                  ),
                  updated_at = now()
            WHERE d.id = $1
            RETURNING total_bytes`,
          [existing.draft_id],
        );

        return {
          asset: updatedRes.rows[0] ? mapAssetRow(updatedRes.rows[0]) : null,
          draftTotalBytes: toNumber(totalRes.rows[0]?.total_bytes),
        };
      });
    },

    async finalizeUploadedAsset(input) {
      return runWithTx(getDbPool(), async (client) => {
        const draftRes = await client.query<DraftRow>(
          `SELECT ${DRAFT_COLUMNS}
             FROM public.listing_drafts
            WHERE id = $1
              AND (status <> 'open' OR NOT EXISTS (SELECT 1 FROM public.expired_drafts_v WHERE draft_id = $1 AND class = 'R3'))
            FOR UPDATE`,
          [input.draftId],
        );
        const draftRow = draftRes.rows[0];
        if (!draftRow) {
          return { ok: false, reason: "not_found" } as const;
        }
        if (draftRow.account_id !== input.accountId) {
          return { ok: false, reason: "forbidden" } as const;
        }
        if (draftRow.status !== "open") {
          return { ok: false, reason: "draft_not_open" } as const;
        }

        const assetRes = await client.query<AssetRow>(
          `SELECT ${ASSET_COLUMNS}
             FROM public.media_assets
            WHERE id = $1
            FOR UPDATE`,
          [input.assetId],
        );
        const assetRow = assetRes.rows[0];
        if (!assetRow) {
          return { ok: false, reason: "not_found" } as const;
        }
        if (
          assetRow.account_id !== input.accountId ||
          assetRow.draft_id !== input.draftId
        ) {
          return { ok: false, reason: "forbidden" } as const;
        }
        if (assetRow.status === "uploaded" || assetRow.status === "verified") {
          return {
            ok: false,
            reason: "already_completed",
            asset: mapAssetRow(assetRow),
            draftTotalBytes: toNumber(draftRow.total_bytes),
          } as const;
        }
        if (assetRow.status !== "uploading") {
          return { ok: false, reason: "invalid_state" } as const;
        }

        const sumRes = await client.query<{ other_bytes: string }>(
          `SELECT COALESCE(SUM(size_bytes), 0)::bigint AS other_bytes
             FROM public.media_assets
            WHERE draft_id = $1
              AND id <> $2
              AND status IN ('uploaded', 'verified')`,
          [input.draftId, input.assetId],
        );
        const otherBytes = toNumber(sumRes.rows[0]?.other_bytes);
        if (otherBytes + input.actualSizeBytes > input.maxDraftBytes) {
          return { ok: false, reason: "draft_size_exceeded" } as const;
        }

        const updatedAssetRes = await client.query<AssetRow>(
          `UPDATE public.media_assets
              SET status = 'uploaded',
                  detected_mime = $2,
                  size_bytes = $3,
                  sha256 = COALESCE($4, sha256),
                  completed_at = now()
            WHERE id = $1
            RETURNING ${ASSET_COLUMNS}`,
          [
            input.assetId,
            input.detectedMime,
            input.actualSizeBytes,
            input.sha256 ?? null,
          ],
        );

        const nextTotalBytes = otherBytes + input.actualSizeBytes;
        await client.query(
          `UPDATE public.listing_drafts
              SET total_bytes = $2,
                  updated_at = now()
            WHERE id = $1`,
          [input.draftId, nextTotalBytes],
        );

        return {
          ok: true,
          asset: mapAssetRow(updatedAssetRes.rows[0]),
          draftTotalBytes: nextTotalBytes,
        } as const;
      });
    },

    async listDraftWithAssets(draftId: string) {
      const pool = getDbPool();
      const [draftRes, assetsRes] = await Promise.all([
        pool.query<DraftRow>(
          `SELECT ${DRAFT_COLUMNS} FROM public.draft_access_v WHERE id = $1`,
          [draftId],
        ),
        pool.query<AssetRow>(
          `SELECT ${ASSET_COLUMNS}
             FROM public.media_assets
            WHERE draft_id = $1
              AND status <> 'deleted'
              AND NOT EXISTS (SELECT 1 FROM public.expired_drafts_v WHERE draft_id = $1)
            ORDER BY created_at ASC`,
          [draftId],
        ),
      ]);
      if (!draftRes.rows[0]) {
        return null;
      }
      return {
        draft: mapDraftRow(draftRes.rows[0]),
        assets: assetsRes.rows.map(mapAssetRow),
      };
    },
  };
}

/**
 * Deterministic in-memory UploadStore strictly for fast unit tests.
 */
export interface InMemoryUploadStore extends UploadStore {
  seedAccount(account: AccountRecord & { authUserId?: string }): void;
  seedDraft(draft: Partial<ListingDraftRecord> & { accountId: string }): ListingDraftRecord;
  getDraft(draftId: string): ListingDraftRecord | null;
  getAsset(assetId: string): MediaAssetRecord | null;
  clear(): void;
}

export function createInMemoryUploadStore(): InMemoryUploadStore {
  const accountsById = new Map<string, AccountRecord>();
  const accountIdByAuthUser = new Map<string, string>();
  const drafts = new Map<string, ListingDraftRecord>();
  const assets = new Map<string, MediaAssetRecord>();

  function recomputeDraftTotal(draftId: string): number {
    let total = 0;
    for (const a of assets.values()) {
      if (
        a.draftId === draftId &&
        (a.status === "uploaded" || a.status === "verified")
      ) {
        total += a.sizeBytes;
      }
    }
    const existing = drafts.get(draftId);
    if (existing) {
      drafts.set(draftId, {
        ...existing,
        totalBytes: total,
        updatedAt: new Date().toISOString(),
      });
    }
    return total;
  }

  return {
    seedAccount(account) {
      accountsById.set(account.id, {
        id: account.id,
        status: account.status,
        role: account.role,
      });
      if (account.authUserId) {
        accountIdByAuthUser.set(account.authUserId, account.id);
      }
    },

    seedDraft(input) {
      const now = new Date().toISOString();
      const status: DraftStatus = input.status ?? "open";
      if (status === "open") {
        for (const d of drafts.values()) {
          if (d.accountId === input.accountId && d.status === "open") {
            throw new Error("Account already has an open draft");
          }
        }
      }
      const record: ListingDraftRecord = {
        id: input.id ?? randomUUID(),
        accountId: input.accountId,
        status,
        payloadJson: input.payloadJson ?? {},
        totalBytes: input.totalBytes ?? 0,
        createdAt: input.createdAt ?? now,
        updatedAt: input.updatedAt ?? now,
      };
      drafts.set(record.id, record);
      return record;
    },

    getDraft(draftId) {
      return drafts.get(draftId) ?? null;
    },

    getAsset(assetId) {
      return assets.get(assetId) ?? null;
    },

    clear() {
      accountsById.clear();
      accountIdByAuthUser.clear();
      drafts.clear();
      assets.clear();
    },

    async findAccountByAuthUserId(authUserId) {
      const id = accountIdByAuthUser.get(authUserId);
      return id ? accountsById.get(id) ?? null : null;
    },

    async findAccountById(accountId) {
      return accountsById.get(accountId) ?? null;
    },

    async getOrCreateOpenDraft(accountId) {
      for (const d of drafts.values()) {
        if (d.accountId === accountId && d.status === "open") {
          return d;
        }
      }
      const now = new Date().toISOString();
      const created: ListingDraftRecord = {
        id: randomUUID(),
        accountId,
        status: "open",
        payloadJson: {},
        totalBytes: 0,
        createdAt: now,
        updatedAt: now,
      };
      drafts.set(created.id, created);
      return created;
    },

    async findDraftById(draftId) {
      return drafts.get(draftId) ?? null;
    },

    async getGlobalPendingUploadBytes() {
      let total = 0;
      for (const a of assets.values()) {
        if (a.status === "uploading") {
          total += a.sizeBytes;
        }
      }
      return total;
    },

    async reserveUploadAsset(input) {
      const draft = drafts.get(input.draftId);
      if (!draft) return { ok: false, reason: "draft_not_found" };
      if (draft.accountId !== input.accountId) {
        return { ok: false, reason: "forbidden" };
      }
      if (draft.status !== "open") {
        return { ok: false, reason: "draft_not_open" };
      }

      let activeBytes = 0;
      let kindCount = 0;
      for (const a of assets.values()) {
        if (
          a.draftId === input.draftId &&
          (a.status === "uploading" ||
            a.status === "uploaded" ||
            a.status === "verified")
        ) {
          activeBytes += a.sizeBytes;
          if (a.kind === input.kind) {
            kindCount += 1;
          }
        }
      }

      const kindLimit = input.limits.perKind[input.kind];
      if (kindCount >= kindLimit.maxCount) {
        return {
          ok: false,
          reason: "kind_limit_exceeded",
          currentKindCount: kindCount,
          currentActiveBytes: activeBytes,
        };
      }
      if (activeBytes + input.sizeBytes > input.limits.maxDraftBytes) {
        return {
          ok: false,
          reason: "draft_size_exceeded",
          currentActiveBytes: activeBytes,
          currentKindCount: kindCount,
        };
      }

      const now = new Date().toISOString();
      const asset: MediaAssetRecord = {
        id: input.assetId,
        draftId: input.draftId,
        accountId: input.accountId,
        kind: input.kind,
        s3Key: input.s3Key,
        uploadId: null,
        originalFilename: input.originalFilename,
        declaredMime: input.declaredMime,
        detectedMime: null,
        sizeBytes: input.sizeBytes,
        sha256: null,
        status: "uploading",
        createdAt: now,
        completedAt: null,
      };
      assets.set(asset.id, asset);
      drafts.set(draft.id, { ...draft, updatedAt: now });

      return {
        ok: true,
        draft: drafts.get(draft.id)!,
        asset,
        activeDraftBytes: activeBytes + input.sizeBytes,
      };
    },

    async attachMultipartUploadId(input) {
      const existing = assets.get(input.assetId);
      if (
        !existing ||
        existing.accountId !== input.accountId ||
        existing.status !== "uploading"
      ) {
        return null;
      }
      const updated: MediaAssetRecord = {
        ...existing,
        uploadId: input.uploadId,
      };
      assets.set(updated.id, updated);
      return updated;
    },

    async findAssetForUpload(input) {
      if (input.assetId) {
        return assets.get(input.assetId) ?? null;
      }
      if (input.uploadId) {
        for (const a of assets.values()) {
          if (a.uploadId === input.uploadId) return a;
        }
      }
      return null;
    },

    async markAssetTerminal(input) {
      const existing = assets.get(input.assetId);
      if (!existing) {
        return { asset: null, draftTotalBytes: 0 };
      }
      const updated: MediaAssetRecord = {
        ...existing,
        status: input.status,
      };
      assets.set(updated.id, updated);
      const draftTotalBytes = recomputeDraftTotal(existing.draftId);
      return { asset: updated, draftTotalBytes };
    },

    async finalizeUploadedAsset(input) {
      const draft = drafts.get(input.draftId);
      if (!draft) return { ok: false, reason: "not_found" };
      if (draft.accountId !== input.accountId) {
        return { ok: false, reason: "forbidden" };
      }
      if (draft.status !== "open") {
        return { ok: false, reason: "draft_not_open" };
      }

      const existing = assets.get(input.assetId);
      if (!existing) return { ok: false, reason: "not_found" };
      if (
        existing.accountId !== input.accountId ||
        existing.draftId !== input.draftId
      ) {
        return { ok: false, reason: "forbidden" };
      }
      if (existing.status === "uploaded" || existing.status === "verified") {
        return {
          ok: false,
          reason: "already_completed",
          asset: existing,
          draftTotalBytes: draft.totalBytes,
        };
      }
      if (existing.status !== "uploading") {
        return { ok: false, reason: "invalid_state" };
      }

      let otherBytes = 0;
      for (const a of assets.values()) {
        if (
          a.draftId === input.draftId &&
          a.id !== input.assetId &&
          (a.status === "uploaded" || a.status === "verified")
        ) {
          otherBytes += a.sizeBytes;
        }
      }
      if (otherBytes + input.actualSizeBytes > input.maxDraftBytes) {
        return { ok: false, reason: "draft_size_exceeded" };
      }

      const now = new Date().toISOString();
      const updated: MediaAssetRecord = {
        ...existing,
        status: "uploaded",
        detectedMime: input.detectedMime,
        sizeBytes: input.actualSizeBytes,
        sha256: input.sha256 ?? existing.sha256,
        completedAt: now,
      };
      assets.set(updated.id, updated);
      const draftTotalBytes = recomputeDraftTotal(input.draftId);
      return {
        ok: true,
        asset: updated,
        draftTotalBytes,
      };
    },

    async listDraftWithAssets(draftId) {
      const draft = drafts.get(draftId);
      if (!draft) return null;
      const list = [...assets.values()]
        .filter((a) => a.draftId === draftId && a.status !== "deleted")
        .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
      return { draft, assets: list };
    },
  };
}
