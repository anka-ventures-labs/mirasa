import { NextResponse } from "next/server";
import { z } from "zod";
import { getBetterAuth, resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { getLocaleCopy } from "@/lib/mira/contracts";
import {
  createPgIntakeTurnStore,
  executeIntakeTurn,
  INTAKE_SKILL_ID,
  type ExecuteIntakeTurnDeps,
} from "@/lib/mira/skills/intake";
import type { Locale } from "@/lib/mira/types";
import {
  checkRateLimit,
  RATE_LIMIT_RULES,
  type RateLimitExecutor,
} from "@/lib/ratelimit";
import { verifyMutationOrigin } from "@/lib/security/verify";

const MAX_REQUEST_BODY_BYTES = 16 * 1024;

export const intakeMiraTurnRequestSchema = z
  .object({
    draft_id: z.string().uuid(),
    conversation_id: z.string().uuid().optional(),
    client_turn_id: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.:-]{1,128}$/, "Invalid client_turn_id"),
    retry_of: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9_.:-]{1,128}$/, "Invalid retry_of")
      .optional(),
    text: z.string().trim().min(1).max(1000),
    locale: z.enum(["vi", "en"]).optional(),
    channel: z.enum(["web", "atum"]).optional(),
  })
  .strict();

export interface AuthenticatedIntakeTurnSession {
  readonly accountId: string;
  readonly authUserId?: string;
}

export type IntakeTurnSessionResolver = (
  request: Request,
) => Promise<AuthenticatedIntakeTurnSession | null>;

export interface IntakeMiraTurnRouteOptions extends ExecuteIntakeTurnDeps {
  readonly resolveSession?: IntakeTurnSessionResolver;
  readonly rateLimitExecutor?: RateLimitExecutor;
  readonly rateLimitSecret?: string;
  readonly allowedOrigins?: readonly string[];
  readonly requireOriginHeader?: boolean;
}

const NO_STORE_HEADERS = {
  "Cache-Control": "no-store",
} as const;

async function resolveDefaultSession(
  request: Request,
  store = createPgIntakeTurnStore(),
): Promise<AuthenticatedIntakeTurnSession | null> {
  const auth = getBetterAuth();
  const session = await auth.api.getSession({
    headers: request.headers,
  });
  const authUserId = session?.user?.id;
  if (!authUserId) {
    return null;
  }
  if (!store.findAccountByAuthUserId) {
    return null;
  }
  const account = await store.findAccountByAuthUserId(authUserId);
  if (!account || account.status !== "verified") {
    return null;
  }
  return {
    accountId: account.id,
    authUserId,
  };
}

/**
 * Authenticated, completion-only `POST /api/intake/mira/turn` handler (§5.1, §5.4, §8.4 Slice C3).
 *
 * - Rejects anonymous requests with `401` (zero model calls, zero DB writes).
 * - Verifies `Origin`, bounded body size, strict Zod schema, and per-account rate limit (6/min).
 * - Runs `mira.intake` on B3's completion-only LC2 executor sharing the 10 free messages cap
 *   (B1 ledger) and daily LLM budgets (B4), redacting exact unit numbers & PII before any model call.
 */
export async function handleIntakeMiraTurnPost(
  request: Request,
  options: IntakeMiraTurnRouteOptions = {},
): Promise<NextResponse> {
  // 1. CSRF / Origin verification (§2.6, §6.2 T25)
  const allowedOrigins = options.allowedOrigins ?? resolveTrustedOrigins();
  if (
    !verifyMutationOrigin(request, allowedOrigins, {
      requireOriginHeader: options.requireOriginHeader ?? false,
    })
  ) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: NO_STORE_HEADERS },
    );
  }

  // 2. Strict authentication gate — ZERO unauthenticated model calls (§4.8, §5.4)
  const sessionResolver =
    options.resolveSession ??
    ((req: Request) => resolveDefaultSession(req, options.turnStore));
  let session: AuthenticatedIntakeTurnSession | null = null;
  try {
    session = await sessionResolver(request);
  } catch {
    session = null;
  }

  if (!session || !session.accountId) {
    return NextResponse.json(
      {
        ok: false,
        error: "unauthenticated",
        message: "Sign in is required to use Mira listing intake.",
      },
      { status: 401, headers: NO_STORE_HEADERS },
    );
  }

  // 3. Bounded body parsing & strict Zod validation
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_body" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_REQUEST_BODY_BYTES) {
    return NextResponse.json(
      { ok: false, error: "payload_too_large" },
      { status: 413, headers: NO_STORE_HEADERS },
    );
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json" },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const parsed = intakeMiraTurnRequestSchema.safeParse(rawJson);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: "validation_error",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      { status: 400, headers: NO_STORE_HEADERS },
    );
  }

  const locale: Locale = parsed.data.locale ?? "vi";

  // 4. Per-account rate limit (6 turns/min, shared `mira_turn` bucket, §6.3)
  const rl = await checkRateLimit({
    rule: RATE_LIMIT_RULES.mira_turn,
    identifier: session.accountId,
    executor: options.rateLimitExecutor,
    secret: options.rateLimitSecret,
  });

  if (!rl.allowed) {
    const copy = getLocaleCopy(locale);
    return NextResponse.json(
      {
        ok: false,
        error: "rate_limited",
        message: copy.common.rate_limited,
      },
      { status: 429, headers: NO_STORE_HEADERS },
    );
  }

  // 5. Execute completion-only verified intake turn (`skill: "mira.intake"`)
  const result = await executeIntakeTurn(
    {
      accountId: session.accountId,
      draftId: parsed.data.draft_id,
      conversationId: parsed.data.conversation_id,
      clientTurnId: parsed.data.client_turn_id,
      retryOf: parsed.data.retry_of,
      text: parsed.data.text,
      locale,
      channel: parsed.data.channel ?? "web",
      signal: request.signal,
    },
    options,
  );

  if (result.kind === "refused") {
    return NextResponse.json(
      {
        ok: false,
        error: result.code,
        message: result.message,
        charged: false,
      },
      {
        status: result.status === 499 ? 409 : result.status,
        headers: NO_STORE_HEADERS,
      },
    );
  }

  return NextResponse.json(
    {
      ok: true,
      completion_only: true,
      skill: INTAKE_SKILL_ID,
      turn_id: result.turnId,
      conversation_id: result.conversationId,
      draft_id: result.draftId,
      status: result.status,
      gate_outcome: result.gateOutcome,
      tier: result.tier,
      locale: result.locale,
      text: result.text,
      parts: result.parts,
      effects: result.effects,
      charged: result.charged,
      replayed: result.replayed,
      ...(result.resting ? { resting: true } : {}),
      ...(result.messagesRemaining !== undefined
        ? { messages_remaining: result.messagesRemaining }
        : {}),
    },
    { status: 200, headers: NO_STORE_HEADERS },
  );
}
