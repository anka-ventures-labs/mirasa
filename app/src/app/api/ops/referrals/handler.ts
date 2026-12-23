import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import {
  authorizeOpsRequest,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { opsJson, resolveOpsPool, writeOpsAudit } from "../jobs/shared";

const VALID_REFERRAL_STATUSES = new Set([
  "pending",
  "rewarded",
  "held_review",
  "rejected",
  "ineligible",
]);

export interface OpsReferralsListDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  recordAudit?: (input: OpsAuditInput) => Promise<void>;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * `GET /api/ops/referrals` (`ops.queue.read`, §7.4):
 * Lists referral attributions (filterable by `?held=true` or `?status=...`)
 * together with the held-for-review count.
 */
export async function handleOpsReferralsListGet(
  request: Request,
  deps: OpsReferralsListDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.queue.read",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  const url = new URL(request.url);
  const heldParam = url.searchParams.get("held")?.trim().toLowerCase();
  const statusParam = url.searchParams.get("status")?.trim() || "";
  const statusFilter =
    heldParam === "true" || heldParam === "1" ? "held_review" : statusParam;

  if (statusFilter && !VALID_REFERRAL_STATUSES.has(statusFilter)) {
    return opsJson(
      {
        ok: false,
        error: "invalid_status_filter",
        allowed: [...VALID_REFERRAL_STATUSES],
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

  const [rowsRes, countRes] = await Promise.all([
    pool.query<{
      referee_id: string;
      referrer_id: string;
      code: string;
      status: string;
      hold_reason: string | null;
      created_at: Date | string;
      rewarded_at: Date | string | null;
      decided_at: Date | string | null;
      decided_by: string | null;
      referee_status: string | null;
      referee_grant_status: string | null;
      referrer_status: string | null;
      referrer_rewarded_total: number;
    }>(
      `SELECT
         r.referee_id,
         r.referrer_id,
         r.code,
         r.status,
         r.hold_reason,
         r.created_at,
         r.rewarded_at,
         r.decided_at,
         r.decided_by,
         a_referee.status AS referee_status,
         a_referee.grant_status AS referee_grant_status,
         a_referrer.status AS referrer_status,
         (SELECT COUNT(*)::integer
            FROM public.referrals r2
           WHERE r2.referrer_id = r.referrer_id
             AND r2.status = 'rewarded') AS referrer_rewarded_total
       FROM public.referrals AS r
       LEFT JOIN public.accounts AS a_referee ON a_referee.id = r.referee_id
       LEFT JOIN public.accounts AS a_referrer ON a_referrer.id = r.referrer_id
       WHERE ($1::text = '' OR r.status = $1::text)
       ORDER BY
         CASE WHEN r.status = 'held_review' THEN 0 ELSE 1 END ASC,
         r.created_at ASC
       LIMIT $2`,
      [statusFilter, limit],
    ),
    pool.query<{ held_count: number }>(
      `SELECT COUNT(*)::integer AS held_count
         FROM public.referrals
        WHERE status = 'held_review'`,
    ),
  ]);

  const referrals = rowsRes.rows.map((r) => ({
    referee_id: String(r.referee_id),
    referrer_id: String(r.referrer_id),
    code: r.code,
    status: r.status,
    hold_reason: r.hold_reason,
    referee_status: r.referee_status,
    referee_grant_status: r.referee_grant_status,
    referrer_status: r.referrer_status,
    referrer_rewarded_total: Number(r.referrer_rewarded_total),
    created_at: toIso(r.created_at),
    rewarded_at: toIso(r.rewarded_at),
    decided_at: toIso(r.decided_at),
    decided_by: r.decided_by,
  }));

  const heldCount = Number(countRes.rows[0]?.held_count ?? 0);

  await writeOpsAudit(
    {
      actor: auth.token.name,
      action: "ops.referrals.list",
      subjectType: "referral_queue",
      subjectId: statusFilter || "all",
      detail: {
        status_filter: statusFilter || null,
        returned: referrals.length,
        held_count: heldCount,
      },
    },
    { pool, recordAudit: deps.recordAudit },
  );

  return opsJson({
    ok: true,
    filter: {
      status: statusFilter || null,
      limit,
    },
    held_count: heldCount,
    referrals,
  });
}
