import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import {
  authorizeOpsRequest,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import {
  JOB_STATUSES,
  opsJson,
  resolveOpsPool,
  writeOpsAudit,
  type TourJobStatus,
} from "./shared";

export interface OpsJobsListDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  recordAudit?: (input: OpsAuditInput) => Promise<void>;
}

const VALID_STATUS_SET = new Set<string>(JOB_STATUSES);

interface QueueJobRow {
  id: string;
  draft_id: string;
  account_id: string;
  listing_id: string | null;
  status: TourJobStatus;
  operator: string | null;
  revision: number;
  state_reason: string | null;
  accepted_at: Date | string | null;
  published_at: Date | string | null;
  closed_at: Date | string | null;
  created_at: Date | string;
  updated_at: Date | string;
  frozen_bundle_json: Record<string, unknown> | null;
  lister_kind: string | null;
}

interface AttentionCountsRow {
  jobs_waiting_over_24h: number;
  held_referrals: number;
  unanswered_questions_over_72h: number;
  dead_outbox: number;
  entitlement_drift: number;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * `GET /api/ops/jobs` (`ops.queue.read`, §7.4):
 * Lists the operator fulfilment queue (filterable by `status` / `state`) together
 * with operational attention counts (jobs waiting >24h, held referrals, unanswered
 * questions >72h, dead outbox rows, and entitlement drift).
 */
export async function handleOpsJobsListGet(
  request: Request,
  deps: OpsJobsListDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.queue.read",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const rawStatus =
    url.searchParams.get("status")?.trim() ||
    url.searchParams.get("state")?.trim() ||
    "";
  if (rawStatus && !VALID_STATUS_SET.has(rawStatus)) {
    return opsJson(
      {
        ok: false,
        error: "invalid_status_filter",
        allowed: JOB_STATUSES,
      },
      400,
    );
  }

  const rawLimit = url.searchParams.get("limit")?.trim();
  let limit = 50;
  if (rawLimit) {
    const parsed = Number.parseInt(rawLimit, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 200) {
      return opsJson({ ok: false, error: "invalid_limit" }, 400);
    }
    limit = parsed;
  }

  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  const [jobsRes, attentionRes] = await Promise.all([
    pool.query<QueueJobRow>(
      `SELECT
         j.id,
         j.draft_id,
         j.account_id,
         j.listing_id,
         j.status,
         j.operator,
         j.revision,
         j.state_reason,
         j.accepted_at,
         j.published_at,
         j.closed_at,
         j.created_at,
         j.updated_at,
         CASE WHEN NOT EXISTS (SELECT 1 FROM public.expired_drafts_v e WHERE e.draft_id = j.draft_id AND e.class = 'R2')
              THEN j.frozen_bundle_json END AS frozen_bundle_json,
         a.lister_kind
       FROM public.tour_jobs AS j
       LEFT JOIN public.accounts AS a ON a.id = j.account_id
       WHERE ($1::text = '' OR j.status = $1::text)
       ORDER BY
         CASE j.status
           WHEN 'submitted' THEN 0
           WHEN 'accepted' THEN 1
           WHEN 'in_progress' THEN 2
           WHEN 'needs_info' THEN 3
           WHEN 'review' THEN 4
           ELSE 5
         END ASC,
         j.created_at ASC
       LIMIT $2`,
      [rawStatus, limit],
    ),
    pool.query<AttentionCountsRow>(
      `SELECT
         (SELECT COUNT(*)::integer
            FROM public.tour_jobs
           WHERE status IN ('submitted', 'accepted', 'in_progress', 'needs_info', 'review')
             AND created_at < now() - interval '24 hours') AS jobs_waiting_over_24h,
         (SELECT COUNT(*)::integer
            FROM public.referrals
           WHERE status = 'held_review') AS held_referrals,
         (SELECT COUNT(*)::integer
            FROM public.listing_questions
           WHERE status IN ('open', 'sent')
             AND public.question_current(first_asked_at) AND first_asked_at < now() - interval '72 hours') AS unanswered_questions_over_72h,
         (SELECT COUNT(*)::integer
            FROM public.notification_outbox
           WHERE status = 'dead') AS dead_outbox,
         (SELECT COUNT(*)::integer
            FROM public.entitlement_drift) AS entitlement_drift`,
    ),
  ]);

  const nowMs = Date.now();
  const jobs = jobsRes.rows.map((row) => {
    const bundle = row.frozen_bundle_json ?? {};
    const site =
      bundle.site && typeof bundle.site === "object"
        ? (bundle.site as Record<string, unknown>)
        : {};
    const publication =
      bundle.publication && typeof bundle.publication === "object"
        ? (bundle.publication as Record<string, unknown>)
        : {};
    const mediaArr = Array.isArray(bundle.media) ? bundle.media : [];
    const createdAtIso = toIso(row.created_at) ?? new Date(nowMs).toISOString();
    const ageHours = Math.max(
      0,
      Math.round(((nowMs - Date.parse(createdAtIso)) / 3_600_000) * 10) / 10,
    );

    return {
      id: String(row.id),
      draft_id: String(row.draft_id),
      account_id: String(row.account_id),
      listing_id: row.listing_id ? String(row.listing_id) : null,
      status: row.status,
      operator: row.operator ?? null,
      revision: Number(row.revision),
      lister_kind: row.lister_kind ?? null,
      site_summary: {
        building: typeof site.building === "string" ? site.building : null,
        development:
          typeof site.development === "string" ? site.development : null,
        city: typeof site.city === "string" ? site.city : null,
        unit_precision:
          typeof publication.unit_precision === "string"
            ? publication.unit_precision
            : null,
      },
      media_count: mediaArr.length,
      state_reason: row.state_reason ?? null,
      age_hours: ageHours,
      accepted_at: toIso(row.accepted_at),
      published_at: toIso(row.published_at),
      closed_at: toIso(row.closed_at),
      created_at: createdAtIso,
      updated_at: toIso(row.updated_at),
    };
  });

  const att = attentionRes.rows[0] ?? {
    jobs_waiting_over_24h: 0,
    held_referrals: 0,
    unanswered_questions_over_72h: 0,
    dead_outbox: 0,
    entitlement_drift: 0,
  };

  await writeOpsAudit(
    {
      actor: auth.token.name,
      action: "ops.jobs.list",
      subjectType: "tour_job_queue",
      subjectId: rawStatus || "all",
      detail: {
        status_filter: rawStatus || null,
        returned: jobs.length,
        attention: att,
      },
    },
    { pool, recordAudit: deps.recordAudit },
  );

  return opsJson({
    ok: true,
    filter: {
      status: rawStatus || null,
      limit,
    },
    jobs,
    attention: {
      jobs_waiting_over_24h: Number(att.jobs_waiting_over_24h),
      held_referrals: Number(att.held_referrals),
      unanswered_questions_over_72h: Number(att.unanswered_questions_over_72h),
      dead_outbox: Number(att.dead_outbox),
      entitlement_drift: Number(att.entitlement_drift),
    },
  });
}
