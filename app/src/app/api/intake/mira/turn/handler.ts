import { NextResponse } from "next/server";
import { z } from "zod";
import {
  prepareAuthenticatedTurnRequest,
  turnNoStoreJson,
} from "@/app/api/mira/turn/handler";
import { getBetterAuth } from "@/lib/auth/better-auth";
import {
  createPgIntakeTurnStore,
  executeIntakeTurn,
  INTAKE_SKILL_ID,
  type ExecuteIntakeTurnDeps,
} from "@/lib/mira/skills/intake";
import type { RateLimitExecutor } from "@/lib/ratelimit";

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

async function resolveDefaultSession(
  request: Request,
  store = createPgIntakeTurnStore(),
): Promise<AuthenticatedIntakeTurnSession | null> {
  const auth = getBetterAuth();
  const session = await auth.api.getSession({ headers: request.headers });
  const authUserId = session?.user?.id;
  if (!authUserId || !store.findAccountByAuthUserId) return null;
  const account = await store.findAccountByAuthUserId(authUserId);
  if (!account || account.status !== "verified") return null;
  return { accountId: account.id, authUserId };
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
  const prep = await prepareAuthenticatedTurnRequest(request, {
    schema: intakeMiraTurnRequestSchema,
    resolveSession:
      options.resolveSession ??
      ((req: Request) => resolveDefaultSession(req, options.turnStore)),
    unauthenticatedMessage: "Sign in is required to use Mira listing intake.",
    allowedOrigins: options.allowedOrigins,
    requireOriginHeader: options.requireOriginHeader,
    rateLimitExecutor: options.rateLimitExecutor,
    rateLimitSecret: options.rateLimitSecret,
  });
  if (!prep.ok) return prep.response;

  const { session, data, locale } = prep;
  const result = await executeIntakeTurn(
    {
      accountId: session.accountId,
      draftId: data.draft_id,
      conversationId: data.conversation_id,
      clientTurnId: data.client_turn_id,
      retryOf: data.retry_of,
      text: data.text,
      locale,
      channel: data.channel ?? "web",
      signal: request.signal,
    },
    options,
  );

  if (result.kind === "refused") {
    return turnNoStoreJson(
      { ok: false, error: result.code, message: result.message, charged: false },
      result.status === 499 ? 409 : result.status,
    );
  }

  return turnNoStoreJson({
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
  });
}
