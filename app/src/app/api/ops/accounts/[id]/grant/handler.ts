import { randomUUID } from "node:crypto";
import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import { z } from "zod";
import { grantOperatorEntitlement } from "@/lib/ledger/ops";
import {
  authorizeOpsRequest,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import {
  isValidUuid,
  OPS_REQUEST_ID_RE,
  opsJson,
  resolveOpsPool,
} from "../../../jobs/shared";

const AccountGrantRequestSchema = z
  .object({
    kind: z.enum(["tour_credit", "chat_message"]),
    amount: z.number().int().min(1),
    reason: z.string().trim().min(1).max(500).optional(),
    note: z.string().trim().min(1).max(500).optional(),
    request_id: z.string().regex(OPS_REQUEST_ID_RE).optional(),
  })
  .strict()
  .superRefine((val, ctx) => {
    if (!val.reason && !val.note) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A non-empty reason (or note) is required for an operator grant",
        path: ["reason"],
      });
    }
  });

export interface OpsAccountGrantDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
}

/**
 * `POST /api/ops/accounts/[id]/grant` (`ops.credit.grant`, §7.4):
 * Invokes B1's bounded, audited `public.entitlement_operator_grant` with
 * server-generated `operator:<requestId>` ledger idempotency key and atomic
 * `audit_events` claim.
 */
export async function handleOpsAccountGrantPost(
  request: Request,
  accountId: string,
  deps: OpsAccountGrantDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.credit.grant",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  if (!isValidUuid(accountId)) {
    return opsJson({ ok: false, error: "invalid_account_id" }, 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return opsJson({ ok: false, error: "invalid_json" }, 400);
  }

  const parsed = AccountGrantRequestSchema.safeParse(rawBody);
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

  const requestId = parsed.data.request_id ?? `ops-grant-${randomUUID()}`;
  const note = (parsed.data.reason ?? parsed.data.note ?? "").trim();

  try {
    const result = await grantOperatorEntitlement(
      {
        requestId,
        actor: auth.token.name,
        accountId,
        kind: parsed.data.kind,
        amount: parsed.data.amount,
        note,
      },
      { db: pool },
    );

    if (result.kind === "completed") {
      return opsJson({
        ok: true,
        request_id: requestId,
        ledger_key: `operator:${requestId}`,
        source: result.source,
        account_id: accountId,
        kind: parsed.data.kind,
        amount: result.amount,
        available: result.available,
        granted_by: auth.token.name,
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
  } catch (err) {
    const pgCode =
      err && typeof err === "object" && "code" in err
        ? String((err as { code?: unknown }).code)
        : "";
    if (pgCode === "22023") {
      return opsJson(
        {
          ok: false,
          error: "amount_out_of_bounds",
          message:
            err instanceof Error
              ? err.message
              : "Grant amount exceeds configured operator adjustment cap.",
        },
        400,
      );
    }
    throw err;
  }
}
