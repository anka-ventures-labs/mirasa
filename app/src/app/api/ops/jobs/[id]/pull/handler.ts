import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import {
  authorizeOpsRequest,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { sha256Buffer } from "@/lib/security/verify";
import { canonicalizeJson, resolveStorageConfig } from "@/lib/storage";
import {
  defaultPresignGetObject,
  isValidUuid,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
  writeOpsAudit,
  type PresignGetObjectFn,
} from "../../shared";

const DEFAULT_PULL_EXPIRY_SECONDS = 300;
const MIN_PULL_EXPIRY_SECONDS = 60;
const MAX_PULL_EXPIRY_SECONDS = 900;

const PullRequestSchema = z
  .object({
    expected_revision: z.number().int().min(1).optional(),
    expires_in_seconds: z
      .number()
      .int()
      .min(MIN_PULL_EXPIRY_SECONDS)
      .max(MAX_PULL_EXPIRY_SECONDS)
      .optional(),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
  })
  .strict();

export interface OpsJobPullDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  privateBucket?: string;
  presignGetObject?: PresignGetObjectFn;
  recordAudit?: (input: OpsAuditInput) => Promise<void>;
}

interface FrozenMediaEntry {
  file: string;
  kind: string;
  sha256: string;
  bytes: number;
  content_type?: string;
}

interface MediaAssetRow {
  id: string;
  kind: string;
  s3_key: string;
  declared_mime: string | null;
  detected_mime: string | null;
  size_bytes: string | number;
  sha256: string | null;
  status: string;
}

/**
 * `POST /api/ops/jobs/[id]/pull` (`ops.job.pull`, §7.2 step 1, §7.4):
 *
 * - Locks an `accepted` job to the authenticated operator and atomically
 *   transitions `accepted -> in_progress` via `tour_job_transition`.
 * - Allows the SAME operator to resume an `in_progress` job cleanly.
 * - Rejects any concurrent or different operator with HTTP 409 (`operator_conflict`).
 * - Returns the frozen `mirasa.intake/1` bundle plus short-lived presigned MinIO GET
 *   links for the job's verified private media assets (never logging signed URLs).
 */
export async function handleOpsJobPullPost(
  request: Request,
  jobId: string,
  deps: OpsJobPullDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.job.pull",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  if (!isValidUuid(jobId)) {
    return opsJson({ ok: false, error: "invalid_job_id" }, 400);
  }

  let parsedBody: z.infer<typeof PullRequestSchema> = {};
  const rawText = await request.text();
  if (rawText.trim().length > 0) {
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawText);
    } catch {
      return opsJson({ ok: false, error: "invalid_json" }, 400);
    }
    const parsed = PullRequestSchema.safeParse(rawJson);
    if (!parsed.success) {
      return opsJson(
        {
          ok: false,
          error: "invalid_request",
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
        400,
      );
    }
    parsedBody = parsed.data;
  }

  const expiresInSeconds =
    parsedBody.expires_in_seconds ?? DEFAULT_PULL_EXPIRY_SECONDS;

  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  const jobRes = await pool.query<{
    id: string;
    draft_id: string;
    account_id: string;
    status: string;
    operator: string | null;
    revision: number;
    frozen_bundle_json: Record<string, unknown>;
    frozen_bundle_sha256: string;
  }>(
    `SELECT id, draft_id, account_id, status, operator, revision,
            frozen_bundle_json, frozen_bundle_sha256
       FROM public.tour_jobs
      WHERE id = $1::uuid
      LIMIT 1`,
    [jobId],
  );

  const job = jobRes.rows[0];
  if (!job) {
    return opsJson({ ok: false, error: "job_not_found" }, 404);
  }

  if (
    parsedBody.expected_revision !== undefined &&
    Number(job.revision) !== parsedBody.expected_revision
  ) {
    return opsJson(
      {
        ok: false,
        error: "revision_mismatch",
        current_status: job.status,
        current_revision: Number(job.revision),
      },
      409,
    );
  }

  let currentStatus = job.status;
  let currentRevision = Number(job.revision);
  let resumed = false;

  if (job.status === "accepted") {
    if (job.operator && job.operator !== auth.token.name) {
      return opsJson(
        {
          ok: false,
          error: "operator_conflict",
          assigned_operator: job.operator,
        },
        409,
      );
    }

    const transRes = await pool.query<{
      outcome: string;
      from_status: string | null;
      to_status: string | null;
      revision: number | null;
    }>(
      `SELECT outcome, from_status, to_status, revision
         FROM public.tour_job_transition(
           $1::uuid,
           $2::integer,
           'in_progress',
           'operator',
           $3::text,
           'Operator pulled frozen bundle for reconstruction'
         )`,
      [job.id, currentRevision, auth.token.name],
    );

    const row = transRes.rows[0];
    if (!row || row.outcome !== "transitioned") {
      // Another concurrent operator or transition won the lock
      const fresh = await pool.query<{
        status: string;
        operator: string | null;
        revision: number;
      }>(
        `SELECT status, operator, revision FROM public.tour_jobs WHERE id = $1::uuid`,
        [job.id],
      );
      const latest = fresh.rows[0];
      const conflictError =
        latest?.operator && latest.operator !== auth.token.name
          ? "operator_conflict"
          : (row?.outcome ?? "revision_mismatch");
      return opsJson(
        {
          ok: false,
          error: conflictError,
          current_status: latest?.status ?? row?.from_status ?? null,
          current_revision: latest ? Number(latest.revision) : row?.revision ?? null,
          assigned_operator: latest?.operator ?? null,
        },
        409,
      );
    }

    currentStatus = "in_progress";
    currentRevision = Number(row.revision);
  } else if (job.status === "in_progress") {
    if (job.operator !== auth.token.name) {
      return opsJson(
        {
          ok: false,
          error: "operator_conflict",
          assigned_operator: job.operator,
        },
        409,
      );
    }
    resumed = true;
  } else {
    return opsJson(
      {
        ok: false,
        error: "invalid_status",
        current_status: job.status,
      },
      409,
    );
  }

  // Load verified/uploaded private media assets for this draft
  const assetsRes = await pool.query<MediaAssetRow>(
    `SELECT id, kind, s3_key, declared_mime, detected_mime, size_bytes, sha256, status
       FROM public.media_assets
      WHERE draft_id = $1::uuid
        AND status IN ('uploaded', 'verified')
        AND size_bytes > 0
        AND sha256 IS NOT NULL
      ORDER BY created_at ASC, id ASC`,
    [job.draft_id],
  );

  const frozenMediaRaw = Array.isArray(job.frozen_bundle_json.media)
    ? (job.frozen_bundle_json.media as FrozenMediaEntry[])
    : [];

  const availableAssets = [...assetsRes.rows];
  const matchedEntries: Array<{
    frozen: FrozenMediaEntry;
    asset: MediaAssetRow;
  }> = [];

  for (const entry of frozenMediaRaw) {
    const idx = availableAssets.findIndex(
      (a) =>
        a.kind === entry.kind &&
        a.sha256 === entry.sha256 &&
        Number(a.size_bytes) === Number(entry.bytes),
    );
    if (idx === -1) {
      return opsJson(
        {
          ok: false,
          error: "media_inventory_mismatch",
          missing_file: entry.file,
        },
        422,
      );
    }
    const [asset] = availableAssets.splice(idx, 1);
    matchedEntries.push({ frozen: entry, asset });
  }

  const privateBucket =
    deps.privateBucket ?? resolveStorageConfig().privateBucket;
  const presignGet = deps.presignGetObject ?? defaultPresignGetObject;

  const mediaDownloads = await Promise.all(
    matchedEntries.map(async ({ frozen, asset }) => {
      const downloadUrl = await presignGet({
        bucket: privateBucket,
        key: asset.s3_key,
        expiresInSeconds,
      });
      return {
        asset_id: String(asset.id),
        file: frozen.file,
        kind: frozen.kind,
        sha256: frozen.sha256,
        bytes: Number(frozen.bytes),
        content_type:
          frozen.content_type ??
          asset.detected_mime ??
          asset.declared_mime ??
          "application/octet-stream",
        download_url: downloadUrl,
        expires_in_seconds: expiresInSeconds,
      };
    }),
  );

  // Audit without ever logging signed URLs (§2.5, §7.4)
  await writeOpsAudit(
    {
      actor: auth.token.name,
      action: "ops.job.pull",
      subjectType: "tour_job",
      subjectId: job.id,
      requestId: parsedBody.request_id,
      inputDigest: sha256Buffer(
        canonicalizeJson({
          job_id: job.id,
          revision: currentRevision,
          resumed,
          media_count: mediaDownloads.length,
        }),
      ),
      resultRef: `job:${job.id}:rev:${currentRevision}`,
      detail: {
        status: currentStatus,
        revision: currentRevision,
        resumed,
        media_count: mediaDownloads.length,
        expires_in_seconds: expiresInSeconds,
      },
    },
    { pool, recordAudit: deps.recordAudit },
  );

  return opsJson({
    ok: true,
    job_id: String(job.id),
    draft_id: String(job.draft_id),
    status: currentStatus,
    revision: currentRevision,
    operator: auth.token.name,
    resumed,
    bundle_sha256: job.frozen_bundle_sha256,
    bundle: job.frozen_bundle_json,
    media: mediaDownloads,
  });
}
