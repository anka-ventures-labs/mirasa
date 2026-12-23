import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import {
  authorizeOpsRequest,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { sha256Buffer } from "@/lib/security/verify";
import { canonicalizeJson } from "@/lib/storage";
import {
  isValidUuid,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
  writeOpsAudit,
} from "../../shared";

const TransitionRequestSchema = z
  .object({
    action: z
      .enum(["accept", "reject", "ask", "review", "resume"])
      .optional(),
    to_status: z
      .enum(["accepted", "rejected", "needs_info", "review", "in_progress"])
      .optional(),
    expected_revision: z.number().int().min(1),
    note: z.string().max(1000).optional(),
    reason: z.string().max(1000).optional(),
    question: z.string().max(1000).optional(),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.action && !val.to_status) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Either action or to_status is required",
        path: ["action"],
      });
    }
    if (val.action && val.to_status) {
      const expected = ACTION_TO_STATUS[val.action];
      if (expected !== val.to_status) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `action '${val.action}' conflicts with to_status '${val.to_status}'`,
          path: ["to_status"],
        });
      }
    }
  });

const ACTION_TO_STATUS: Record<
  "accept" | "reject" | "ask" | "review" | "resume",
  "accepted" | "rejected" | "needs_info" | "review" | "in_progress"
> = {
  accept: "accepted",
  reject: "rejected",
  ask: "needs_info",
  review: "review",
  resume: "in_progress",
};

export interface OpsJobTransitionDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  recordAudit?: (input: OpsAuditInput) => Promise<void>;
}

/**
 * `POST /api/ops/jobs/[id]/transition` (`ops.job.transition`, §7.4):
 * Invokes C2's atomic `public.tour_job_transition` (`accept`, `reject` releasing
 * held `tour_credit`, `ask` -> `needs_info`, `review`, `resume`) with optimistic
 * `expected_revision` check and operator attribution derived solely from the
 * authenticated ops token.
 */
export async function handleOpsJobTransitionPost(
  request: Request,
  jobId: string,
  deps: OpsJobTransitionDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.job.transition",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  if (!isValidUuid(jobId)) {
    return opsJson({ ok: false, error: "invalid_job_id" }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return opsJson({ ok: false, error: "invalid_json" }, 400);
  }

  const parsed = TransitionRequestSchema.safeParse(rawBody);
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

  const data = parsed.data;
  const targetStatus = data.to_status ?? ACTION_TO_STATUS[data.action!];
  const rawNote = (data.note ?? data.reason ?? data.question ?? "").trim();
  const resolvedNote = rawNote.length > 0 ? rawNote : null;

  if (targetStatus === "rejected" && !resolvedNote) {
    return opsJson(
      { ok: false, error: "reason_required", message: "Rejecting a job requires a non-empty reason." },
      400,
    );
  }
  if (targetStatus === "needs_info" && !resolvedNote) {
    return opsJson(
      { ok: false, error: "question_required", message: "Asking for info requires a non-empty question." },
      400,
    );
  }

  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  // Verify operator ownership before mutating active assigned jobs
  const currentRes = await pool.query<{
    id: string;
    status: string;
    operator: string | null;
    revision: number;
  }>(
    `SELECT id, status, operator, revision
       FROM public.tour_jobs
      WHERE id = $1::uuid
      LIMIT 1`,
    [jobId],
  );
  const current = currentRes.rows[0];
  if (!current) {
    return opsJson({ ok: false, error: "job_not_found" }, 404);
  }

  if (
    current.operator &&
    current.operator !== auth.token.name &&
    (targetStatus === "needs_info" ||
      targetStatus === "review" ||
      targetStatus === "in_progress")
  ) {
    return opsJson(
      {
        ok: false,
        error: "operator_conflict",
        assigned_operator: current.operator,
      },
      409,
    );
  }

  const res = await pool.query<{
    outcome: string;
    job_id: string | null;
    from_status: string | null;
    to_status: string | null;
    revision: number | null;
    hold_released: boolean;
  }>(
    `SELECT outcome, job_id, from_status, to_status, revision, hold_released
       FROM public.tour_job_transition(
         $1::uuid,
         $2::integer,
         $3::text,
         'operator',
         $4::text,
         $5::text
       )`,
    [
      jobId,
      data.expected_revision,
      targetStatus,
      auth.token.name,
      resolvedNote,
    ],
  );

  const row = res.rows[0];
  if (!row) {
    return opsJson({ ok: false, error: "transition_failed" }, 500);
  }

  if (row.outcome === "not_found") {
    return opsJson({ ok: false, error: "job_not_found" }, 404);
  }
  if (row.outcome === "revision_mismatch") {
    return opsJson(
      {
        ok: false,
        error: "revision_mismatch",
        current_status: row.from_status,
        current_revision: row.revision,
      },
      409,
    );
  }
  if (row.outcome === "invalid_transition") {
    return opsJson(
      {
        ok: false,
        error: "invalid_transition",
        current_status: row.from_status,
        current_revision: row.revision,
      },
      409,
    );
  }
  if (row.outcome === "forbidden_actor") {
    return opsJson({ ok: false, error: "forbidden" }, 403);
  }

  await writeOpsAudit(
    {
      actor: auth.token.name,
      action: "ops.job.transition",
      subjectType: "tour_job",
      subjectId: jobId,
      requestId: data.request_id,
      inputDigest: sha256Buffer(
        canonicalizeJson({
          job_id: jobId,
          expected_revision: data.expected_revision,
          to_status: targetStatus,
          note: resolvedNote,
        }),
      ),
      resultRef: `job:${jobId}:rev:${row.revision}`,
      detail: {
        from_status: row.from_status,
        to_status: row.to_status,
        revision: row.revision,
        hold_released: Boolean(row.hold_released),
        note: resolvedNote,
      },
    },
    { pool, recordAudit: deps.recordAudit },
  );

  return opsJson({
    ok: true,
    job_id: String(row.job_id),
    from_status: row.from_status,
    to_status: row.to_status,
    revision: Number(row.revision),
    hold_released: Boolean(row.hold_released),
    operator: auth.token.name,
  });
}
