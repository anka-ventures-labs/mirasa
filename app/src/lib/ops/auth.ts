import { NextResponse } from "next/server";
import { getPool } from "@/lib/db/pool";
import {
  extractBearerToken,
  sha256Buffer,
  verifyBearerToken,
  verifyHeaderSecret,
} from "@/lib/security/verify";

export const OPS_INGRESS_HEADER = "x-mirasa-ops-ingress";

export interface AuthenticatedOpsToken {
  id: string;
  name: string;
  capabilities: string[];
}

export type OpsTokenLookup = (
  tokenHash: Buffer,
) => Promise<AuthenticatedOpsToken | null>;

export interface AuthorizeOpsOptions {
  requiredCapability?: string;
  requiredAnyCapability?: readonly string[];
  lookupToken?: OpsTokenLookup;
}

export type OpsAuthResult =
  | {
      ok: true;
      token: AuthenticatedOpsToken;
    }
  | {
      ok: false;
      status: 401 | 403 | 404;
      code:
        | "not_found"
        | "missing_token"
        | "invalid_token"
        | "insufficient_capability";
      response: NextResponse;
    };

async function defaultLookupOpsToken(
  tokenHash: Buffer,
): Promise<AuthenticatedOpsToken | null> {
  const pool = getPool("ops");
  if (!pool) return null;

  try {
    const res = await pool.query<{
      id: string;
      name: string;
      capabilities: string[];
    }>("SELECT id, name, capabilities FROM public.ops_authenticate_token($1)", [
      tokenHash,
    ]);
    const row = res.rows[0];
    if (!row) return null;
    return {
      id: String(row.id),
      name: String(row.name),
      capabilities: Array.isArray(row.capabilities)
        ? row.capabilities.map(String)
        : [],
    };
  } catch {
    return null;
  }
}

/**
 * Dual-gate ops authentication (§2.3, §6.2 T33, §7.4):
 *
 * Gate 1: Requires `X-Mirasa-Ops-Ingress` matching `OPS_INGRESS_SECRET` in constant time.
 *         Returns HTTP 404 when absent or wrong so `/api/ops/*` appears nonexistent on the public host.
 *
 * Gate 2: Independently requires a valid SHA-256 hashed bearer token in `ops_tokens`
 *         that is not revoked and holds the required capability (401 / 403).
 */
export async function authorizeOpsRequest(
  request: Request,
  options: AuthorizeOpsOptions = {},
): Promise<OpsAuthResult> {
  const expectedIngressSecret = process.env.OPS_INGRESS_SECRET?.trim();
  const ingressOk = verifyHeaderSecret(
    request,
    OPS_INGRESS_HEADER,
    expectedIngressSecret,
  );

  if (!ingressOk) {
    return {
      ok: false,
      status: 404,
      code: "not_found",
      response: NextResponse.json(
        { error: "not_found" },
        { status: 404, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }

  const rawToken = extractBearerToken(request);
  if (!rawToken) {
    return {
      ok: false,
      status: 401,
      code: "missing_token",
      response: NextResponse.json(
        { ok: false, error: "unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }

  const tokenHash = sha256Buffer(rawToken);
  const lookup = options.lookupToken ?? defaultLookupOpsToken;
  const token = await lookup(tokenHash);

  if (!token) {
    return {
      ok: false,
      status: 401,
      code: "invalid_token",
      response: NextResponse.json(
        { ok: false, error: "unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }

  if (
    options.requiredCapability &&
    !token.capabilities.includes(options.requiredCapability)
  ) {
    return {
      ok: false,
      status: 403,
      code: "insufficient_capability",
      response: NextResponse.json(
        { ok: false, error: "forbidden" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }

  if (
    options.requiredAnyCapability &&
    options.requiredAnyCapability.length > 0 &&
    !options.requiredAnyCapability.some((cap) =>
      token.capabilities.includes(cap),
    )
  ) {
    return {
      ok: false,
      status: 403,
      code: "insufficient_capability",
      response: NextResponse.json(
        { ok: false, error: "forbidden" },
        { status: 403, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }

  return { ok: true, token };
}

export type CronAuthResult =
  | { ok: true }
  | {
      ok: false;
      status: 401 | 503;
      code: "unauthorized" | "cron_unconfigured";
      response: NextResponse;
    };

/**
 * Constant-time `CRON_SECRET` verifier for `/api/cron/*` routes (§2.3).
 * Accepts `Authorization: Bearer <CRON_SECRET>`, `X-Mirasa-Cron-Secret`, or `X-Cron-Secret`.
 * Fails closed when `CRON_SECRET` is unset (503) or credentials mismatch (401).
 */
export function requireCronSecret(request: Request): CronAuthResult {
  const expected = process.env.CRON_SECRET?.trim();
  if (!expected) {
    return {
      ok: false,
      status: 503,
      code: "cron_unconfigured",
      response: NextResponse.json(
        { ok: false, error: "cron_unconfigured" },
        { status: 503, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }

  const ok =
    verifyBearerToken(request, expected) ||
    verifyHeaderSecret(request, "x-mirasa-cron-secret", expected) ||
    verifyHeaderSecret(request, "x-cron-secret", expected);

  if (!ok) {
    return {
      ok: false,
      status: 401,
      code: "unauthorized",
      response: NextResponse.json(
        { ok: false, error: "unauthorized" },
        { status: 401, headers: { "Cache-Control": "no-store" } },
      ),
    };
  }

  return { ok: true };
}

export interface OpsAuditInput {
  actor: string;
  action: string;
  subjectType?: string;
  subjectId?: string;
  requestId?: string;
  inputDigest?: Buffer;
  resultRef?: string;
  detail?: Record<string, unknown>;
}

/**
 * Append an audit record to `audit_events` using the `ops` pool (§7.4).
 */
export async function recordOpsAuditEvent(input: OpsAuditInput): Promise<void> {
  const pool = getPool("ops");
  if (!pool) return;

  await pool.query(
    `INSERT INTO public.audit_events
      (actor, action, subject_type, subject_id, request_id, input_digest, result_ref, detail)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
    [
      input.actor,
      input.action,
      input.subjectType ?? null,
      input.subjectId ?? null,
      input.requestId ?? null,
      input.inputDigest ?? null,
      input.resultRef ?? null,
      input.detail ? JSON.stringify(input.detail) : null,
    ],
  );
}
