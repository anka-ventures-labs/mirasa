import { randomUUID } from "node:crypto";
import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import {
  authorizeOpsRequest,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { decideHeldReferral } from "@/lib/referrals/ops";
import {
  isValidUuid,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
} from "../../../jobs/shared";

const ReferralDecideRequestSchema = z
  .object({
    decision: z.enum(["approve", "reject"]),
    note: z.string().max(500).optional(),
    reason: z.string().max(500).optional(),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
  })
  .strict();

export interface OpsReferralDecideDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
}

/**
 * `POST /api/ops/referrals/[refereeId]/decide` (`ops.referral.decide`, §7.4):
 * Invokes B1's atomic `public.referral_decide` (`approve` / `reject`) with
 * operator attribution and atomic `audit_events` claim.
 */
export async function handleOpsReferralDecidePost(
  request: Request,
  refereeId: string,
  deps: OpsReferralDecideDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.referral.decide",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  if (!isValidUuid(refereeId)) {
    return opsJson({ ok: false, error: "invalid_referee_id" }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return opsJson({ ok: false, error: "invalid_json" }, 400);
  }

  const parsed = ReferralDecideRequestSchema.safeParse(rawBody);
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

  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  const requestId = parsed.data.request_id ?? `ops-ref-${randomUUID()}`;
  const note =
    (parsed.data.note ?? parsed.data.reason ?? "").trim() || undefined;

  const result = await decideHeldReferral(
    {
      requestId,
      actor: auth.token.name,
      refereeAccountId: refereeId,
      decision: parsed.data.decision,
      note,
    },
    { db: pool },
  );

  if (result.kind === "completed") {
    return opsJson({
      ok: true,
      request_id: requestId,
      source: result.source,
      referee_id: refereeId,
      referrer_id: result.referrerAccountId,
      status: result.status,
      decided_by: auth.token.name,
    });
  }

  const statusCode = result.reason === "not_found" ? 404 : 409;
  return opsJson(
    {
      ok: false,
      error: result.reason,
      source: result.source,
      request_id: requestId,
    },
    statusCode,
  );
}
