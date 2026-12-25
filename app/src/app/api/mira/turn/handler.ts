import { createPgQuestionStore } from "@/lib/questions/service";
import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveAuthSessionFromHeaders } from "@/app/api/account/_lib/session";
import { resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { getLocaleCopy } from "@/lib/mira/contracts";
import type { Locale } from "@/lib/mira/types";
import {
  checkRateLimit,
  RATE_LIMIT_RULES,
  type RateLimitExecutor,
} from "@/lib/ratelimit";
import { verifyMutationOrigin } from "@/lib/security/verify";
import {
  executeVerifiedTurn,
  type ExecuteMiraTurnDeps,
} from "@/lib/turn/executor";
import { createPgTurnStore } from "@/lib/turn/store";

const MAX_REQUEST_BODY_BYTES = 16 * 1024;

export const miraTurnRequestSchema = z
  .object({
    conversation_id: z.string().uuid().optional(),
    listing_id: z.string().uuid().optional(),
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, "Invalid listing slug")
      .optional(),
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
  .strict()
  .refine((data) => Boolean(data.listing_id || data.slug), {
    message: "Either listing_id or slug is required.",
    path: ["listing_id"],
  });

export interface AuthenticatedTurnSession {
  readonly accountId: string;
  readonly authUserId?: string;
  /** Raw `ba_session.token` for session-bound SQL. A credential: never log or return it. */
  readonly sessionToken: string;
}

export type TurnSessionResolver = (
  request: Request,
) => Promise<AuthenticatedTurnSession | null>;

export interface MiraTurnRouteOptions extends ExecuteMiraTurnDeps {
  readonly resolveSession?: TurnSessionResolver;
  readonly rateLimitExecutor?: RateLimitExecutor;
  readonly rateLimitSecret?: string;
  readonly allowedOrigins?: readonly string[];
  readonly requireOriginHeader?: boolean;
}

const NO_STORE_HEADERS = { "Cache-Control": "no-store" } as const;

export function turnNoStoreJson(body: unknown, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE_HEADERS });
}

/**
 * Shared origin, auth, bounded 16 KiB JSON + Zod validation, and per-account
 * rate-limit gate used by both `/api/mira/turn` and `/api/intake/mira/turn`.
 */
export async function prepareAuthenticatedTurnRequest<
  TSession extends { readonly accountId: string },
  TSchema extends z.ZodType<{ locale?: Locale }>,
>(
  request: Request,
  config: {
    readonly schema: TSchema;
    readonly resolveSession: (req: Request) => Promise<TSession | null>;
    readonly unauthenticatedMessage: string;
    readonly allowedOrigins?: readonly string[];
    readonly requireOriginHeader?: boolean;
    readonly rateLimitExecutor?: RateLimitExecutor;
    readonly rateLimitSecret?: string;
  },
): Promise<
  | { ok: true; session: TSession; data: z.infer<TSchema>; locale: Locale }
  | { ok: false; response: NextResponse }
> {
  // 1. CSRF / Origin verification (§2.6, §6.2 T25)
  const allowedOrigins = config.allowedOrigins ?? resolveTrustedOrigins();
  if (
    !verifyMutationOrigin(request, allowedOrigins, {
      requireOriginHeader: config.requireOriginHeader ?? false,
    })
  ) {
    return { ok: false, response: turnNoStoreJson({ ok: false, error: "invalid_origin" }, 403) };
  }

  // 2. Strict authentication gate — ZERO unauthenticated model calls (§4.8, T9)
  let session: TSession | null = null;
  try {
    session = await config.resolveSession(request);
  } catch {
    session = null;
  }
  if (!session || !session.accountId) {
    return {
      ok: false,
      response: turnNoStoreJson(
        { ok: false, error: "unauthenticated", message: config.unauthenticatedMessage },
        401,
      ),
    };
  }

  // 3. Bounded body parsing & strict Zod validation
  let rawText: string;
  try {
    rawText = await request.text();
  } catch {
    return { ok: false, response: turnNoStoreJson({ ok: false, error: "invalid_body" }, 400) };
  }
  if (Buffer.byteLength(rawText, "utf8") > MAX_REQUEST_BODY_BYTES) {
    return { ok: false, response: turnNoStoreJson({ ok: false, error: "payload_too_large" }, 413) };
  }

  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    return { ok: false, response: turnNoStoreJson({ ok: false, error: "invalid_json" }, 400) };
  }

  const parsed = config.schema.safeParse(rawJson);
  if (!parsed.success) {
    return {
      ok: false,
      response: turnNoStoreJson(
        {
          ok: false,
          error: "validation_error",
          issues: parsed.error.issues.map((i) => ({
            path: i.path.join("."),
            message: i.message,
          })),
        },
        400,
      ),
    };
  }

  const locale: Locale = parsed.data.locale ?? "vi";

  // 4. Per-account rate limit (6 turns/min, §6.3)
  const rl = await checkRateLimit({
    rule: RATE_LIMIT_RULES.mira_turn,
    identifier: session.accountId,
    executor: config.rateLimitExecutor,
    secret: config.rateLimitSecret,
  });
  if (!rl.allowed) {
    const copy = getLocaleCopy(locale);
    return {
      ok: false,
      response: turnNoStoreJson(
        { ok: false, error: "rate_limited", message: copy.common.rate_limited },
        429,
      ),
    };
  }

  return { ok: true, session, data: parsed.data, locale };
}

async function resolveDefaultSession(
  request: Request,
  store = createPgTurnStore(),
): Promise<AuthenticatedTurnSession | null> {
  const session = await resolveAuthSessionFromHeaders(request.headers);
  if (!session || !store.findAccountByAuthUserId) return null;
  const account = await store.findAccountByAuthUserId(session.userId);
  if (!account || account.status !== "verified") return null;
  return {
    accountId: account.id,
    authUserId: session.userId,
    sessionToken: session.sessionToken,
  };
}

/**
 * Authenticated, completion-only `POST /api/mira/turn` handler (§4.8, §5.1, §6.2 T9).
 *
 * - Rejects anonymous requests with 401 (zero model calls, zero DB writes).
 * - Verifies `Origin`, body size, Zod schema, and per-account rate limit (6/min).
 * - Never streams unverified draft bytes; returns only the committed verified parts.
 */
export async function handleMiraTurnPost(
  request: Request,
  options: MiraTurnRouteOptions = {},
): Promise<NextResponse> {
  const prep = await prepareAuthenticatedTurnRequest(request, {
    schema: miraTurnRequestSchema,
    resolveSession:
      options.resolveSession ??
      ((req: Request) => resolveDefaultSession(req, options.store)),
    unauthenticatedMessage: "Sign in is required to chat with Mira.",
    allowedOrigins: options.allowedOrigins,
    requireOriginHeader: options.requireOriginHeader,
    rateLimitExecutor: options.rateLimitExecutor,
    rateLimitSecret: options.rateLimitSecret,
  });
  if (!prep.ok) return prep.response;

  const { session, data, locale } = prep;
  const result = await executeVerifiedTurn(
    {
      accountId: session.accountId,
      sessionToken: session.sessionToken,
      conversationId: data.conversation_id,
      listingId: data.listing_id,
      slug: data.slug,
      clientTurnId: data.client_turn_id,
      retryOf: data.retry_of,
      text: data.text,
      locale,
      channel: data.channel ?? "web",
      signal: request.signal,
    },
    { ...options, questionStore: options.questionStore ?? createPgQuestionStore() },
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
    turn_id: result.turnId,
    conversation_id: result.conversationId,
    status: result.status,
    gate_outcome: result.gateOutcome,
    tier: result.tier,
    locale: result.locale,
    dossier_version: result.dossierVersion,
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
