import { randomUUID } from "node:crypto";
import type { ChatMessagePart } from "@anka-ventures/expert-react";
import {
  createExpertRuntime,
  defineSkill,
  type CompletedText,
  type ExpertExecution,
  type OpenRouterChatRequest,
  type OrdinaryPrivateScope,
} from "@anka-ventures/expert-runtime";
import {
  computeActualMicroUsdFromTokens,
  estimateWorstCaseMicroUsd,
  reconcileLlmUsage,
  releaseLlmBudget,
  resolveConservativeUnknownCostMicroUsd,
  takeLlmBudget,
  usdToMicroUsdCeil,
  type BudgetCallOptions,
  type ReconcileLlmUsageInput,
  type ReleaseLlmBudgetInput,
  type TakeLlmBudgetInput,
} from "@/lib/budgets";
import { detectFieldKeys, matchQuickQuestion } from "@/lib/mira/quick-match";
import {
  createEmptyTurnEvidence,
  executePublicPropertyTool,
  PUBLIC_PROPERTY_SKILL_ID,
  type MutableTurnEvidence,
} from "@/lib/mira/skills/public-property";
import type { ListingDossierV1, Locale } from "@/lib/mira/types";
import type { QuestionStore } from "@/lib/questions/service";
import {
  computeHmacSha256Buffer,
  computeHmacSha256Hex,
} from "@/lib/security/verify";
import {
  getBudgetRestingNotice,
  getCheckedFallback,
  getQuotaExhaustedNotice,
} from "./copy";
import { verifyLocalizedDraft, verifyMiraDraft } from "./gate";
import {
  buildMiraOpenRouterRequest,
  createDefaultSafeTransport,
  MIRA_LISTING_SYSTEM_PROMPT_PREFIX,
  resolveLocalizerModel,
  resolveRepairModel,
  resolveWriterModel,
} from "./lc2-client";
import {
  collectSensitiveUnitStrings,
  detectPiiOrUnitLeak,
  projectDossierForModel,
  redactForModelAndStorage,
} from "./redact";
import { renderMiraTokens, verifyAllRenderedNumbersTraced } from "./renderer";
import { createPgTurnStore, MIRA_APP_ID, type TurnStore } from "./store";
import type {
  ExecuteMiraTurnInput,
  ExecuteMiraTurnResult,
  HostEffect,
  Lc2ModelTransport,
  Lc2TransportResponse,
  RenderedTokenTrace,
  TurnChannel,
  TurnGateOutcome,
} from "./types";

const DEV_FALLBACK_REQUEST_HMAC_SECRET =
  "mirasa-dev-only-request-hmac-secret-not-for-prod";

export const DEFAULT_TURN_DEADLINE_MS = 20_000;
export const DEFAULT_WRITER_BUDGET_MS = 11_000;
export const DEFAULT_REPAIR_BUDGET_MS = 4_000;
export const DEFAULT_LOCALIZER_BUDGET_MS = 4_000;
export const DEFAULT_COMMIT_RESERVE_MS = 1_000;
export const MAX_TOOL_ROUNDS = 4;
export const MAX_HISTORY_TURNS = 6;

export interface TurnDeadlineBudgets {
  readonly totalDeadlineMs: number;
  readonly writerMs: number;
  readonly repairMs: number;
  readonly localizerMs: number;
  readonly commitReserveMs: number;
}

export const DEFAULT_TURN_BUDGETS: TurnDeadlineBudgets = {
  totalDeadlineMs: DEFAULT_TURN_DEADLINE_MS,
  writerMs: DEFAULT_WRITER_BUDGET_MS,
  repairMs: DEFAULT_REPAIR_BUDGET_MS,
  localizerMs: DEFAULT_LOCALIZER_BUDGET_MS,
  commitReserveMs: DEFAULT_COMMIT_RESERVE_MS,
};

export interface BudgetPort {
  take(input: TakeLlmBudgetInput): ReturnType<typeof takeLlmBudget>;
  reconcile(input: ReconcileLlmUsageInput): ReturnType<typeof reconcileLlmUsage>;
  release(input: ReleaseLlmBudgetInput): ReturnType<typeof releaseLlmBudget>;
}

export function createPgBudgetPort(options?: BudgetCallOptions): BudgetPort {
  return {
    take: (input) => takeLlmBudget(input, options),
    reconcile: (input) => reconcileLlmUsage(input, options),
    release: (input) => releaseLlmBudget(input, options),
  };
}

export interface ExecuteMiraTurnDeps {
  readonly store?: TurnStore;
  readonly budget?: BudgetPort;
  readonly transport?: Lc2ModelTransport;
  readonly questionStore?: QuestionStore;
  readonly requestHmacSecret?: string;
  readonly stageBudgets?: Partial<TurnDeadlineBudgets>;
  readonly writerModel?: string;
  readonly repairModel?: string;
  readonly localizerModel?: string;
  /** Optional observer called right before every outbound model request (for testing/auditing). */
  readonly onModelRequest?: (req: OpenRouterChatRequest) => void;
  /** Optional hook executed right before commit (for testing mid-turn consent withdrawal / expiry races). */
  readonly onBeforeCommit?: () => Promise<void>;
  readonly now?: () => Date;
}

function resolveRequestHmacSecret(explicit?: string): string {
  const configured = explicit?.trim() || process.env.REQUEST_HMAC_SECRET?.trim();
  if (configured && configured.length >= 16) return configured;
  const isProd =
    process.env.MIRASA_ENV === "production" ||
    process.env.NODE_ENV === "production";
  if (isProd) {
    throw new Error("REQUEST_HMAC_SECRET (>= 16 chars) is required in production.");
  }
  return DEV_FALLBACK_REQUEST_HMAC_SECRET;
}

/**
 * Server-derived idempotency key (§5.1, I5).
 * Follows SDK `retryOf` back to the original client turn ID so retry chains
 * share ONE idempotency key across reconnects and never double-charge.
 */
export function computeTurnIdempotencyKey(params: {
  readonly channel: TurnChannel;
  readonly conversationId: string;
  readonly clientTurnId: string;
  readonly retryOf?: string;
  readonly secret?: string;
}): string {
  const canonicalTurnId = (params.retryOf?.trim() || params.clientTurnId.trim());
  const digest = computeHmacSha256Hex(
    resolveRequestHmacSecret(params.secret),
    `${params.channel}\0${params.conversationId}\0${canonicalTurnId}`,
  );
  return `turn:${params.channel}:${digest.slice(0, 40)}`;
}

/** A lost first response also loses the conversation ID. Derive the same
 * scoped UUID on retry so the existing turn can be replayed before admission. */
export function firstConversationId(
  accountId: string, target: string, channel: TurnChannel, clientTurnId: string, secret?: string,
): string {
  const hex = computeHmacSha256Hex(resolveRequestHmacSecret(secret),
    JSON.stringify(["conversation", accountId, target, channel, clientTurnId.trim()]));
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Input fingerprint HMAC binding content + locale + listing + conversation
 * so reusing a turn ID with different text or locale is refused with 409 (§5.1).
 */
export function computeTurnInputHmac(params: {
  readonly conversationId: string;
  readonly listingId: string;
  readonly locale: Locale;
  readonly redactedText: string;
  readonly secret?: string;
}): Buffer {
  return computeHmacSha256Buffer(
    resolveRequestHmacSecret(params.secret),
    `${params.conversationId}\0${params.listingId}\0${params.locale}\0${params.redactedText.trim()}`,
  );
}

class BudgetExhaustedMidTurnError extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`budget_exhausted:${reason}`);
    this.name = "BudgetExhaustedMidTurnError";
    this.reason = reason;
  }
}

class ConsentWithdrawnError extends Error {
  constructor() {
    super("consent_withdrawn");
    this.name = "ConsentWithdrawnError";
  }
}

class TurnAbortedError extends Error {
  constructor(message = "turn_aborted") {
    super(message);
    this.name = "TurnAbortedError";
  }
}

async function* singleChunkStream(text: string): AsyncIterable<string> {
  yield text;
}

async function withStageTimeout<T>(
  work: (signal: AbortSignal) => Promise<T>,
  budgetMs: number,
  parentSignal: AbortSignal,
): Promise<T> {
  if (budgetMs <= 0) {
    throw new Error("stage_timeout");
  }
  if (parentSignal.aborted) {
    throw new TurnAbortedError();
  }

  const controller = new AbortController();
  const onParentAbort = () =>
    controller.abort(parentSignal.reason ?? new TurnAbortedError());
  parentSignal.addEventListener("abort", onParentAbort, { once: true });

  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(new Error("stage_timeout"));
          reject(new Error("stage_timeout"));
        }, budgetMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
    parentSignal.removeEventListener("abort", onParentAbort);
  }
}

interface PendingBudgetCall {
  readonly usageId: string;
  readonly modelRoute: string;
  readonly reservedMicroUsd: number;
  actualMicroUsd: number | null;
  inputTokens: number | null;
  outputTokens: number | null;
  unknownCost: boolean;
  dispatched: boolean;
  settledOrReleased: boolean;
}

function buildMessageParts(
  text: string,
  effects: readonly HostEffect[],
): ChatMessagePart[] {
  const parts: ChatMessagePart[] = [{ type: "text", text }];
  for (const eff of effects) {
    parts.push({
      type: "host",
      kind: eff.type,
      payload: eff,
    });
  }
  return parts;
}

function deduplicateEffects(effects: readonly HostEffect[]): HostEffect[] {
  const seen = new Set<string>();
  const out: HostEffect[] = [];
  for (const eff of effects) {
    let key: string;
    switch (eff.type) {
      case "fact.card":
        key = `fact.card:${eff.field_key}`;
        break;
      case "calc.card":
        key = `calc.card:${eff.calc_key}`;
        break;
      case "tour.jump":
        key = `tour.jump:${eff.view_id}`;
        break;
      case "tour.open_photo":
        key = `tour.open_photo:${eff.photo_id}`;
        break;
      case "question.card":
        key = `question.card:${eff.field_keys.join(",")}:${eff.summary}`;
        break;
      case "lead.offer":
        key = `lead.offer:${eff.reason}:${eff.listing_slug}`;
        break;
    }
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(eff);
  }
  return out;
}

function buildProjectionSystemMessage(dossier: ListingDossierV1): string {
  const projection = projectDossierForModel(dossier);
  return `Current listing state projection (facts and approved view IDs only — never invent values):\n${JSON.stringify(projection)}`;
}

/**
 * Completion-only LC2 Verified Turn Executor (`executeVerifiedTurn`, §5.1–5.3, §8.3 Slice B3).
 *
 * - Runs Stage A writer + bounded tool loop + private gate + at most ONE bounded repair
 *   via `@anka-ventures/expert-runtime` (`OrdinaryPrivateScope` seam ready for Atum Phase 3).
 * - Never streams unverified draft deltas to the caller.
 * - Strict fact/card separation: UI cards & tour effects NEVER enter model prompts/history.
 * - Charges `1 chat_message` and reconciles LLM usage ONLY on verified commit; releases
 *   entitlement hold and budget reservations cleanly on failure, fallback, budget=0, or abort.
 */
export async function executeVerifiedTurn(
  input: ExecuteMiraTurnInput,
  deps: ExecuteMiraTurnDeps = {},
): Promise<ExecuteMiraTurnResult> {
  const startedAt = Date.now();
  const locale: Locale = input.locale ?? "vi";
  const channel: TurnChannel = input.channel ?? "web";
  const nowFn = deps.now ?? (() => new Date());
  const store = deps.store ?? createPgTurnStore();
  const budget = deps.budget ?? createPgBudgetPort();
  const transport = deps.transport ?? createDefaultSafeTransport();
  const budgets: TurnDeadlineBudgets = {
    ...DEFAULT_TURN_BUDGETS,
    ...(deps.stageBudgets ?? {}),
  };

  if (!input.accountId?.trim()) {
    return {
      kind: "refused",
      code: "unauthenticated",
      status: 401,
      message: "Authentication is required.",
      charged: false,
    };
  }

  if (input.signal?.aborted) {
    return {
      kind: "refused",
      code: "aborted",
      status: 499,
      message: "Turn request was aborted before admission.",
      charged: false,
    };
  }

  // Root deadline controller covering the entire turn (20s default, §5.1)
  const rootController = new AbortController();
  const onCallerAbort = () => {
    rootController.abort(input.signal?.reason ?? new TurnAbortedError());
  };
  if (input.signal) {
    input.signal.addEventListener("abort", onCallerAbort, { once: true });
  }
  const deadlineTimer = setTimeout(() => {
    rootController.abort(new Error("turn_deadline_exceeded"));
  }, Math.max(1, budgets.totalDeadlineMs));

  const timeRemainingForWork = (): number =>
    budgets.totalDeadlineMs -
    budgets.commitReserveMs -
    (Date.now() - startedAt);

  try {
    // 1. Load published listing from public projection ONLY (never listing_private)
    const listing = await store.loadPublicListing({
      listingId: input.listingId,
      slug: input.slug,
    });
    if (!listing) {
      return {
        kind: "refused",
        code: "listing_not_found",
        status: 404,
        message: "Published listing not found.",
        charged: false,
      };
    }

    // 2. Check active consent BEFORE replay or admission (§5.1)
    const initialConsent = await store.checkAccountConsent(input.accountId);
    if (!initialConsent.active) {
      return {
        kind: "refused",
        code: "consent_required",
        status: 403,
        message: "Active chat consent is required.",
        charged: false,
      };
    }

    // 3. Resolve / create scoped conversation (strictly bound to account + listing)
    const convRes = await store.getOrCreateConversation({
      conversationId: input.conversationId,
      initialId: input.conversationId ? undefined : firstConversationId(
        input.accountId, `listing:${listing.listingId}`, channel, input.retryOf || input.clientTurnId, deps.requestHmacSecret),

      accountId: input.accountId,
      listingId: listing.listingId,
      surface: "listing_public",
      skill: PUBLIC_PROPERTY_SKILL_ID,
      locale,
    });
    if (!convRes.ok) {
      return {
        kind: "refused",
        code: "conversation_forbidden",
        status: 403,
        message: "Conversation does not belong to this account and listing.",
        charged: false,
      };
    }
    const conversation = convRes.conversation;

    // 4. Redact PII and strip unit numbers BEFORE storage, fingerprinting, or model egress
    const sensitiveUnits = collectSensitiveUnitStrings(
      listing.dossier,
      input.extraSensitiveUnits,
    );
    const redactedInput = redactForModelAndStorage(input.text, {
      sensitiveUnitStrings: sensitiveUnits,
      maxLength: 500,
    });
    const sanitizedUserText = redactedInput.text;

    const idempotencyKey = computeTurnIdempotencyKey({
      channel,
      conversationId: conversation.id,
      clientTurnId: input.clientTurnId,
      retryOf: input.retryOf,
      secret: deps.requestHmacSecret,
    });
    const inputHmacBuffer = computeTurnInputHmac({
      conversationId: conversation.id,
      listingId: listing.listingId,
      locale,
      redactedText: sanitizedUserText,
      secret: deps.requestHmacSecret,
    });
    const inputHmacHex = inputHmacBuffer.toString("hex");

    // Helper to evaluate replay/conflict for an existing turn record
    const handleExistingTurn = (
      existing: NonNullable<Awaited<ReturnType<TurnStore["findTurnByIdempotencyKey"]>>>,
    ): ExecuteMiraTurnResult => {
      if (
        existing.accountId !== input.accountId ||
        existing.conversationId !== conversation.id ||
        existing.listingId !== listing.listingId ||
        existing.inputHmacHex !== inputHmacHex
      ) {
        return {
          kind: "refused",
          code: "input_fingerprint_mismatch",
          status: 409,
          message: "Idempotency key was already used with different input or scope.",
          charged: false,
        };
      }

      if (existing.expired) {
        return { kind: "refused", code: "turn_expired", status: 409, message: "Turn expired.", charged: false };
      }
      if (existing.status === "admitted") {
        return {
          kind: "refused",
          code: "turn_in_progress",
          status: 409,
          message: "A turn with this idempotency key is currently in progress.",
          charged: false,
        };
      }

      // Stale replay guard: if dossier version changed since original committed turn, refuse stale replay
      if (
        existing.dossierVersion !== null &&
        existing.dossierVersion !== listing.dossierVersion
      ) {
        return {
          kind: "refused",
          code: "stale_replay",
          status: 409,
          message:
            "Listing facts were updated since this turn was created; please submit a fresh question.",
          charged: false,
        };
      }

      const savedText = existing.assistantText ?? getCheckedFallback(existing.locale);
      const savedEffects = existing.effectsJson ?? [];
      const savedParts =
        existing.partsJson ?? buildMessageParts(savedText, savedEffects);

      return {
        kind: "replay",
        turnId: existing.id,
        conversationId: existing.conversationId,
        status: existing.status === "committed" ? "committed" : "fallback",
        gateOutcome: existing.gateOutcome ?? "fallback",
        tier: existing.tier,
        locale: existing.locale,
        dossierVersion: existing.dossierVersion ?? listing.dossierVersion,
        text: savedText,
        canonicalText: existing.canonicalText ?? "",
        parts: savedParts,
        effects: savedEffects,
        charged: false,
        replayed: true,
        ...(existing.failureReason?.includes("budget") ? { resting: true } : {}),
      };
    };

    // 5. Check idempotency key replay FIRST (zero second charge, zero second model call!)
    const preExisting = await store.findTurnByIdempotencyKey(idempotencyKey);
    if (preExisting) {
      return handleExistingTurn(preExisting);
    }

    // 6. Optional Tier-0 deterministic fast path (free, zero LLM tokens)
    if (input.allowTier0FastPath) {
      const quick = matchQuickQuestion(listing.dossier, sanitizedUserText, {
        locale,
      });
      const isCompleteDeterministic =
        (quick.kind === "single_field" ||
          quick.kind === "calc" ||
          quick.kind === "tour_command") &&
        !quick.escalatable &&
        !quick.offer_contact;
      if (isCompleteDeterministic) {
        const turnId = randomUUID();
        const admitFree = await store.admitTurnAtomic({
          turnId,
          conversationId: conversation.id,
          accountId: input.accountId,
          listingId: listing.listingId,
          idempotencyKey,
          inputHmacBuffer,
          tier: "deterministic",
          locale,
          dossierVersion: listing.dossierVersion,
          userTextRedacted: sanitizedUserText,
          reserveMessage: false,
        });
        if (admitFree.kind === "existing") {
          return handleExistingTurn(admitFree.turn);
        }
        if (admitFree.kind === "account_ineligible") {
          return {
            kind: "refused",
            code: "account_ineligible",
            status: 403,
            message: "Account must be verified and active.",
            charged: false,
          };
        }
        if (admitFree.kind === "consent_required") {
          return {
            kind: "refused",
            code: "consent_required",
            status: 403,
            message: "Active chat consent is required.",
            charged: false,
          };
        }
        if (admitFree.kind === "admitted") {
          const effects: HostEffect[] = quick.effects
            .filter((e) => e.kind === "tour.command")
            .map((e) =>
              e.cmd === "jump"
                ? {
                    type: "tour.jump" as const,
                    effect_id: `eff_q_${turnId.slice(0, 8)}`,
                    view_id: e.view_id,
                    label: e.label,
                  }
                : {
                    type: "tour.open_photo" as const,
                    effect_id: `eff_q_${turnId.slice(0, 8)}`,
                    photo_id: e.photo_id,
                    view_id: e.view_id,
                    label: e.label,
                  },
            );
          const parts = buildMessageParts(quick.answer_text, effects);
          await store.commitTurnAtomic({
            turnId,
            accountId: input.accountId,
            listingId: listing.listingId,
            holdId: null,
            expectedDossierVersion: listing.dossierVersion,
            expectedConsentSeq: initialConsent.latestSeq,
            gateOutcome: "passed",
            canonicalText: quick.answer_text,
            assistantText: quick.answer_text,
            parts,
            effects,
            usageEventId: null,
            costMicroUsd: 0,
            chargeMessage: false,
          });
          return {
            kind: "completed",
            turnId,
            conversationId: conversation.id,
            status: "committed",
            gateOutcome: "passed",
            tier: "deterministic",
            locale,
            dossierVersion: listing.dossierVersion,
            text: quick.answer_text,
            canonicalText: quick.answer_text,
            parts,
            effects,
            charged: false,
            replayed: false,
          };
        }
      }
    }

    // 7. Atomic LC2 admission: verify account + consent + reserve 1 chat_message hold + insert 'admitted' turn
    const turnId = randomUUID();
    const admission = await store.admitTurnAtomic({
      turnId,
      conversationId: conversation.id,
      accountId: input.accountId,
      listingId: listing.listingId,
      idempotencyKey,
      inputHmacBuffer,
      tier: "lc2",
      locale,
      dossierVersion: listing.dossierVersion,
      userTextRedacted: sanitizedUserText,
      reserveMessage: true,
    });

    if (admission.kind === "existing") {
      return handleExistingTurn(admission.turn);
    }
    if (admission.kind === "account_ineligible") {
      return {
        kind: "refused",
        code: "account_ineligible",
        status: 403,
        message: "Account must be verified and active.",
        charged: false,
      };
    }
    if (admission.kind === "consent_required") {
      return {
        kind: "refused",
        code: "consent_required",
        status: 403,
        message: "Active chat consent is required.",
        charged: false,
      };
    }
    if (admission.kind === "quota_exhausted") {
      return {
        kind: "refused",
        code: "quota_exhausted",
        status: 429,
        message: getQuotaExhaustedNotice(locale),
        charged: false,
      };
    }

    const holdId = admission.holdId;
    const pendingBudgetCalls: PendingBudgetCall[] = [];

    // A failed answer releases the user's message, but dispatched provider
    // calls still count against the operator's daily spend cap.
    const finishFailedBudget = async (reason: string): Promise<void> => {
      for (const call of pendingBudgetCalls) {
        if (call.settledOrReleased || call.dispatched) continue;
        await budget.release({ usageId: call.usageId, reason });
        call.settledOrReleased = true;
      }
      await reconcileAllPendingBudgets();
    };

    const reconcileAllPendingBudgets = async (): Promise<{
      lastUsageId: string | null;
      totalMicroUsd: number;
    }> => {
      let lastUsageId: string | null = null;
      let totalMicroUsd = 0;
      for (const call of pendingBudgetCalls) {
        lastUsageId = call.usageId;
        if (call.settledOrReleased) continue;
        const conservativeFallback = resolveConservativeUnknownCostMicroUsd({
          modelRoute: call.modelRoute,
          reservedMicroUsd: call.reservedMicroUsd,
        });
        const rec = await budget.reconcile({
          usageId: call.usageId,
          actualMicroUsd: call.unknownCost ? null : call.actualMicroUsd,
          conservativeFallbackMicroUsd: call.unknownCost
            ? conservativeFallback
            : undefined,
          inputTokens: call.inputTokens,
          outputTokens: call.outputTokens,
          unknownCost: call.unknownCost,
        });
        call.settledOrReleased = true;
        totalMicroUsd += rec.settledMicroUsd;
      }
      return { lastUsageId, totalMicroUsd };
    };

    const assertConsentStillCurrent = async (): Promise<void> => {
      const check = await store.checkAccountConsent(input.accountId);
      if (!check.active || check.latestSeq !== initialConsent.latestSeq) {
        throw new ConsentWithdrawnError();
      }
    };

    // Helper: budget-gated, consent-fenced single physical model dispatch
    const dispatchBudgetedModelCall = async (params: {
      readonly stage: "writer" | "repair" | "localizer";
      readonly round: number;
      readonly model: string;
      readonly request: OpenRouterChatRequest;
      readonly maxInputTokens: number;
      readonly maxOutputTokens: number;
      readonly signal: AbortSignal;
    }): Promise<Lc2TransportResponse> => {
      if (params.signal.aborted || rootController.signal.aborted) {
        throw new TurnAbortedError();
      }
      await assertConsentStillCurrent();

      // Include assistant tool arguments and tool outputs on every round.
      const outbound = JSON.stringify(params.request.messages);
      if (detectPiiOrUnitLeak(outbound, sensitiveUnits).length) throw new Error("unsafe_model_request");

      const reserveMicroUsd = estimateWorstCaseMicroUsd({
        modelRoute: params.model,
        maxInputTokens: params.maxInputTokens,
        maxOutputTokens: params.maxOutputTokens,
        maxReasoningTokens: params.stage === "writer" ? 512 : 0,
      });

      const budgetTake = await budget.take({
        idempotencyKey: `turn:${turnId}:${params.stage}:${params.round}`,
        listingId: listing.listingId,
        accountId: input.accountId,
        turnId,
        modelRoute: params.model,
        reserveMicroUsd,
      });

      if (!budgetTake.ok || !budgetTake.usageId) {
        throw new BudgetExhaustedMidTurnError(budgetTake.reason);
      }

      const callRec: PendingBudgetCall = {
        usageId: budgetTake.usageId,
        modelRoute: params.model,
        reservedMicroUsd: reserveMicroUsd,
        actualMicroUsd: null,
        inputTokens: null,
        outputTokens: null,
        unknownCost: true,
        dispatched: false,
        settledOrReleased: false,
      };
      pendingBudgetCalls.push(callRec);

      // Audit observer BEFORE dispatch
      deps.onModelRequest?.(params.request);

      callRec.dispatched = true;
      const response = await transport.complete(params.request, {
        stage: params.stage,
        round: params.round,
        signal: params.signal,
      });

      // Extract provider usage accounting
      const usage = response.usage;
      const inTok =
        typeof usage?.promptTokens === "number" && usage.promptTokens >= 0
          ? Math.round(usage.promptTokens)
          : null;
      const outTok =
        typeof usage?.completionTokens === "number" && usage.completionTokens >= 0
          ? Math.round(usage.completionTokens)
          : null;

      if (typeof usage?.costUsd === "number" && Number.isFinite(usage.costUsd)) {
        callRec.actualMicroUsd = usdToMicroUsdCeil(usage.costUsd);
        callRec.unknownCost = false;
      } else {
        const computed = computeActualMicroUsdFromTokens({
          modelRoute: params.model,
          inputTokens: inTok,
          outputTokens: outTok,
        });
        if (computed !== null) {
          callRec.actualMicroUsd = computed;
          callRec.unknownCost = false;
        } else {
          callRec.actualMicroUsd = null;
          callRec.unknownCost = true;
        }
      }
      callRec.inputTokens = inTok;
      callRec.outputTokens = outTok;

      return response;
    };

    // 8. Load scoped conversation history (redacted user text + token-form canonical answers ONLY;
    //    NEVER UI cards, NEVER unit numbers, NEVER other listings!)
    const historyPairs = await store.getRecentVerifiedHistory(
      conversation.id,
      MAX_HISTORY_TURNS,
    );
    const historyMessages: Array<Record<string, unknown>> = [];
    for (const pair of historyPairs) {
      historyMessages.push({
        role: "user",
        content: redactForModelAndStorage(pair.userTextRedacted, {
          sensitiveUnitStrings: sensitiveUnits,
        }).text,
      });
      historyMessages.push({
        role: "assistant",
        content: redactForModelAndStorage(pair.canonicalText, {
          sensitiveUnitStrings: sensitiveUnits,
        }).text,
      });
    }

    const evidence: MutableTurnEvidence = createEmptyTurnEvidence();
    let collectedEffects: HostEffect[] = [];
    let stageASecondFailure = false;
    let firstDispatchBudgetExhausted = false;
    let failureReason = "gate_failed";

    const writerModel = deps.writerModel ?? resolveWriterModel();
    const repairModel = deps.repairModel ?? resolveRepairModel();
    const localizerModel = deps.localizerModel ?? resolveLocalizerModel();

    const makeGateCtx = (stage: "stage_a" | "stage_b", loc: Locale) => ({
      dossier: listing.dossier,
      locale: loc,
      visitorText: sanitizedUserText,
      stage,
      evidence,
      sensitiveUnitStrings: sensitiveUnits,
    });

    // 9. Stage A on `@anka-ventures/expert-runtime` (`OrdinaryPrivateScope`, <= 1 repair, completion-only!)
    const skill = defineSkill({
      id: PUBLIC_PROPERTY_SKILL_ID,
      verify({ text, repairCount }) {
        const verdict = verifyMiraDraft(text, makeGateCtx("stage_a", "vi"));
        if (verdict.ok) {
          return { kind: "retain" };
        }
        failureReason = `gate:${verdict.reasons.join(",")}`;
        if (repairCount === 0) {
          return {
            kind: "repair",
            instruction:
              verdict.repairHint ??
              "Fix all grounding violations using only canonical tokens.",
          };
        }
        stageASecondFailure = true;
        return { kind: "retain" };
      },
    });

    const runtime = createExpertRuntime<{
      calls: number;
    }>({
      skills: [skill],
      onUsage() {
        // Inner physical calls are metered via B4 budget port individually
      },
    });

    const runtimeScope: OrdinaryPrivateScope = {
      kind: "ordinary-private",
      appId: MIRA_APP_ID,
      accountId: input.accountId,
      conversationId: conversation.id,
    };

    let verifiedFinalDraft = "";
    let gateOutcome: TurnGateOutcome = "fallback";
    let renderedText = getCheckedFallback(locale);
    let canonicalText = "";
    let renderedTraces: readonly RenderedTokenTrace[] = [];
    let commitReady = false;

    try {
      const writerBudget = Math.min(budgets.writerMs, timeRemainingForWork());
      if (writerBudget <= 0) {
        throw new Error("stage_timeout");
      }

      const stageAResult: CompletedText = await withStageTimeout(
        async (stageSignal) => {
          const exec = runtime.run({
            skillId: PUBLIC_PROPERTY_SKILL_ID,
            scope: runtimeScope,
            signal: stageSignal,
            writer: async ({ signal }) => {
              const messages: Array<Record<string, unknown>> = [
                { role: "system", content: MIRA_LISTING_SYSTEM_PROMPT_PREFIX },
                {
                  role: "system",
                  content: buildProjectionSystemMessage(listing.dossier),
                },
                ...historyMessages,
                { role: "user", content: sanitizedUserText },
              ];

              const dedupCache = new Map<
                string,
                { toModel: Record<string, unknown>; effects: readonly HostEffect[] }
              >();
              let draftText = "";
              let calls = 0;

              for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
                const req = buildMiraOpenRouterRequest({
                  model: writerModel,
                  messages,
                  includeTools: true,
                  maxTokens: 600,
                  effort: "low",
                });

                const resp = await withStageTimeout(
                  (s) =>
                    dispatchBudgetedModelCall({
                      stage: "writer",
                      round,
                      model: writerModel,
                      request: req,
                      maxInputTokens: 2500,
                      maxOutputTokens: 600,
                      signal: s,
                    }),
                  Math.min(budgets.writerMs, timeRemainingForWork()),
                  signal ?? stageSignal,
                );
                calls += 1;

                const toolCalls = resp.toolCalls ?? [];
                if (toolCalls.length === 0) {
                  draftText = resp.content.trim();
                  break;
                }

                messages.push({
                  role: "assistant",
                  content: resp.content || "",
                  tool_calls: toolCalls.map((tc) => ({
                    id: tc.id,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: tc.argumentsJson,
                    },
                  })),
                });

                for (const tc of toolCalls) {
                  let parsedArgs: unknown = {};
                  try {
                    parsedArgs = JSON.parse(tc.argumentsJson || "{}");
                  } catch {
                    parsedArgs = {};
                  }

                  const dedupKey = `${tc.name}:${JSON.stringify(parsedArgs)}`;
                  let toolOut = dedupCache.get(dedupKey);
                  if (!toolOut) {
                    const executed = await executePublicPropertyTool(
                      tc.name,
                      parsedArgs,
                      {
                        turnId,
                        conversationId: conversation.id,
                        sessionToken: input.sessionToken,
                        listingId: listing.listingId,
                        dossier: listing.dossier,
                        locale,
                        evidence,
                        questionStore: deps.questionStore,
                        extraSensitiveUnits: input.extraSensitiveUnits,
                        now: nowFn(),
                      },
                    );
                    toolOut = {
                      toModel: executed.toModel,
                      effects: executed.effects,
                    };
                    dedupCache.set(dedupKey, toolOut);
                    if (executed.effects.length > 0) {
                      collectedEffects.push(...executed.effects);
                    }
                  }

                  // STRICT FACT/CARD SEPARATION (I4): ONLY `toModel` is serialized to the LLM!
                  // `effects` (UI cards, tour commands) NEVER enter `messages`.
                  messages.push({
                    role: "tool",
                    tool_call_id: tc.id,
                    content: JSON.stringify(toolOut.toModel),
                  });
                }
              }

              return {
                textStream: singleChunkStream(draftText),
                usage: Promise.resolve({ calls }),
              };
            },

            // Bounded SINGLE repair pass (§5.1): NEVER echoes rejected raw draft!
            repair: async ({ instruction, signal }) => {
              const repairBudget = Math.min(
                budgets.repairMs,
                timeRemainingForWork(),
              );
              if (repairBudget <= 0) {
                throw new Error("stage_timeout");
              }

              const repairReq = buildMiraOpenRouterRequest({
                model: repairModel,
                includeTools: false,
                maxTokens: 500,
                effort: "low",
                messages: [
                  { role: "system", content: MIRA_LISTING_SYSTEM_PROMPT_PREFIX },
                  {
                    role: "system",
                    content: buildProjectionSystemMessage(listing.dossier),
                  },
                  {
                    role: "user",
                    content: [
                      `Visitor intent (sanitized): ${sanitizedUserText}`,
                      `Repair instructions (do not invent any numbers or facts): ${instruction}`,
                      "Write a fresh, verified Vietnamese reply using ONLY canonical tokens from the retrieved facts.",
                    ].join("\n\n"),
                  },
                ],
              });

              const resp = await withStageTimeout(
                (s) =>
                  dispatchBudgetedModelCall({
                    stage: "repair",
                    round: 0,
                    model: repairModel,
                    request: repairReq,
                    maxInputTokens: 2000,
                    maxOutputTokens: 500,
                    signal: s,
                  }),
                repairBudget,
                signal ?? stageSignal,
              );

              return {
                textStream: singleChunkStream(resp.content.trim()),
                usage: Promise.resolve({ calls: 1 }),
              };
            },
          });

          // Strictly completion-only: consume & discard internal SDK deltas (I1)
          const unsub = exec.subscribe(() => undefined);
          try {
            return await exec.completed;
          } finally {
            unsub();
          }
        },
        writerBudget + budgets.repairMs,
        rootController.signal,
      );

      if (!stageASecondFailure && !rootController.signal.aborted) {
        const verifiedViDraft = stageAResult.text.trim();
        let candidateForRender = verifiedViDraft;
        let localizationPassed = true;

        // 10. Stage B Localizer when locale === "en" (I3: failure -> checked English fallback!)
        if (locale === "en") {
          const locBudget = Math.min(
            budgets.localizerMs,
            timeRemainingForWork(),
          );
          if (locBudget <= 0) {
            throw new Error("stage_timeout");
          }

          const locReq = buildMiraOpenRouterRequest({
            model: localizerModel,
            includeTools: false,
            maxTokens: 500,
            effort: "low",
            messages: [
              {
                role: "system",
                content:
                  "Translate the verified Vietnamese property assistant reply into clear, natural English. Preserve EVERY {{fact:...}}, {{calc:...}}, {{unknown:...}}, {{view:...}}, {{photo:...}}, {{faq:...}}, and {{caveat:...}} token verbatim in the exact same order. Never add digits, currency/unit words, guarantees, polarity swaps, or Vietnamese prose.",
              },
              { role: "user", content: verifiedViDraft },
            ],
          });

          const locResp = await withStageTimeout(
            (s) =>
              dispatchBudgetedModelCall({
                stage: "localizer",
                round: 0,
                model: localizerModel,
                request: locReq,
                maxInputTokens: 1200,
                maxOutputTokens: 500,
                signal: s,
              }),
            locBudget,
            rootController.signal,
          );

          const locVerdict = verifyLocalizedDraft(
            locResp.content.trim(),
            verifiedViDraft,
            {
              dossier: listing.dossier,
              visitorText: sanitizedUserText,
              evidence,
              sensitiveUnitStrings: sensitiveUnits,
            },
          );

          if (!locVerdict.ok) {
            localizationPassed = false;
            failureReason = `localization_failed:${locVerdict.reasons.join(",")}`;
          } else {
            candidateForRender = locResp.content.trim();
          }
        }

        if (localizationPassed) {
          // 11. Independently ensure any unknown visitor-asked field is recorded if questionStore exists (§5.3.4)
          const visitorFields = detectFieldKeys(sanitizedUserText);
          const unrecordedUnknowns = visitorFields.filter((k) => {
            const entry = listing.dossier.fields[k];
            return (
              (!entry || entry.state === "unknown") &&
              !evidence.recordedQuestionFieldKeys.has(k)
            );
          });
          if (unrecordedUnknowns.length > 0 && deps.questionStore) {
            const esc = await deps.questionStore.createOrJoinQuestion({
              listingSlug: listing.dossier.slug,
              questionText: sanitizedUserText,
              explicitFieldKey: unrecordedUnknowns[0] ?? null,
              locale,
              sessionToken: input.sessionToken ?? null,
              visitorId: randomUUID(),
              conversationId: conversation.id,
              notifyEmail: null,
              notifyConsentedAt: null,
              noticeVersion: null,
              noticeDigest: null,
              now: nowFn(),
            });
            if (esc.found) {
              for (const k of unrecordedUnknowns) {
                evidence.recordedQuestionFieldKeys.add(k);
              }
              collectedEffects.push({
                type: "question.card",
                question_id: esc.questionId,
                field_keys: unrecordedUnknowns,
                summary: sanitizedUserText,
                recorded: true,
              });
            }
          }

          // 12. Deterministic zero-model token rendering (§5.2, G7)
          const renderOut = renderMiraTokens(
            candidateForRender,
            listing.dossier,
            locale,
            {
              recordedQuestionFieldKeys: evidence.recordedQuestionFieldKeys,
            },
          );
          const traceCheck = verifyAllRenderedNumbersTraced(renderOut);

          if (renderOut.ok && traceCheck.ok) {
            verifiedFinalDraft = candidateForRender;
            canonicalText = renderOut.canonicalText;
            renderedText = renderOut.text;
            renderedTraces = renderOut.traces;
            gateOutcome = stageAResult.repairCount === 1 ? "repaired" : "passed";
            commitReady = true;
          } else {
            failureReason = `render_failed:${[
              ...renderOut.errors,
              ...traceCheck.untracedNumbers.map((n) => `untraced_num:${n}`),
            ].join(",")}`;
          }
        }
      }
    } catch (err) {
      if (err instanceof BudgetExhaustedMidTurnError) {
        failureReason = err.reason;
        if (pendingBudgetCalls.length === 0) {
          firstDispatchBudgetExhausted = true;
        }
      } else if (err instanceof ConsentWithdrawnError) {
        failureReason = "consent_withdrawn";
        await finishFailedBudget("consent_withdrawn");
        await store.failOrFallbackTurnAtomic({
          turnId,
          accountId: input.accountId,
          holdId,
          targetStatus: "failed",
          assistantText: null,
          parts: null,
          effects: null,
          failureReason,
          usageEventId: pendingBudgetCalls[0]?.usageId ?? null,
          costMicroUsd: 0,
        });
        return {
          kind: "refused",
          code: "consent_required",
          status: 403,
          message: "Consent was withdrawn during turn execution.",
          charged: false,
        };
      } else if (input.signal?.aborted) {
        failureReason = "caller_aborted";
        await finishFailedBudget("caller_aborted");
        await store.failOrFallbackTurnAtomic({
          turnId,
          accountId: input.accountId,
          holdId,
          targetStatus: "failed",
          assistantText: null,
          parts: null,
          effects: null,
          failureReason,
          usageEventId: pendingBudgetCalls[0]?.usageId ?? null,
          costMicroUsd: 0,
        });
        return {
          kind: "refused",
          code: "aborted",
          status: 499,
          message: "Turn request was aborted by caller.",
          charged: false,
        };
      } else {
        failureReason =
          err instanceof Error ? err.message.slice(0, 120) : "lc2_execution_error";
      }
    }

    // Optional test seam before atomic commit
    if (commitReady && deps.onBeforeCommit) {
      await deps.onBeforeCommit();
    }

    // Re-check caller abort before committing
    if (input.signal?.aborted) {
      await finishFailedBudget("caller_aborted");
      await store.failOrFallbackTurnAtomic({
        turnId,
        accountId: input.accountId,
        holdId,
        targetStatus: "failed",
        assistantText: null,
        parts: null,
        effects: null,
        failureReason: "caller_aborted",
        usageEventId: pendingBudgetCalls[0]?.usageId ?? null,
        costMicroUsd: 0,
      });
      return {
        kind: "refused",
        code: "aborted",
        status: 499,
        message: "Turn request was aborted before commit.",
        charged: false,
      };
    }

    // 13A. Budget exhausted before any dispatch -> resting notice, release hold cleanly, ZERO charge, ZERO model call!
    if (firstDispatchBudgetExhausted) {
      const restingText = getBudgetRestingNotice(locale);
      const restingParts = buildMessageParts(restingText, []);
      await finishFailedBudget(failureReason);
      await store.failOrFallbackTurnAtomic({
        turnId,
        accountId: input.accountId,
        holdId,
        targetStatus: "fallback",
        assistantText: restingText,
        parts: restingParts,
        effects: [],
        failureReason,
        usageEventId: null,
        costMicroUsd: 0,
      });
      return {
        kind: "completed",
        turnId,
        conversationId: conversation.id,
        status: "fallback",
        gateOutcome: "fallback",
        tier: "lc2",
        locale,
        dossierVersion: listing.dossierVersion,
        text: restingText,
        canonicalText: "",
        parts: restingParts,
        effects: [],
        charged: false,
        replayed: false,
        resting: true,
      };
    }

    // 13B. Verified commit path: atomically settle 1 chat_message + commit turn + reconcile LLM budget ONLY on commit!
    if (commitReady && verifiedFinalDraft) {
      const finalEffects = deduplicateEffects(collectedEffects);
      const finalParts = buildMessageParts(renderedText, finalEffects);

      const commitRes = await store.commitTurnAtomic({
        turnId,
        accountId: input.accountId,
        listingId: listing.listingId,
        holdId,
        expectedDossierVersion: listing.dossierVersion,
        expectedConsentSeq: initialConsent.latestSeq,
        gateOutcome,
        canonicalText,
        assistantText: renderedText,
        parts: finalParts,
        effects: finalEffects,
        usageEventId: pendingBudgetCalls[pendingBudgetCalls.length - 1]?.usageId ?? null,
        costMicroUsd: null,
        chargeMessage: true,
      });

      if (commitRes.kind === "committed") {
        // Reconcile all LLM budget holds ONLY after verified commit succeeds
        await reconcileAllPendingBudgets();
        return {
          kind: "completed",
          turnId,
          conversationId: conversation.id,
          status: "committed",
          gateOutcome,
          tier: "lc2",
          locale,
          dossierVersion: listing.dossierVersion,
          text: renderedText,
          canonicalText,
          parts: finalParts,
          effects: finalEffects,
          charged: true,
          replayed: false,
          messagesRemaining: admission.messagesRemaining,
          traces: renderedTraces,
        };
      }

      // Commit aborted due to consent withdrawal, hold expiry, or stale dossier
      if (commitRes.reason === "consent_withdrawn") {
        await finishFailedBudget("consent_withdrawn");
        await store.failOrFallbackTurnAtomic({
          turnId,
          accountId: input.accountId,
          holdId,
          targetStatus: "failed",
          assistantText: null,
          parts: null,
          effects: null,
          failureReason: "consent_withdrawn",
          usageEventId: pendingBudgetCalls[0]?.usageId ?? null,
          costMicroUsd: 0,
        });
        return {
          kind: "refused",
          code: "consent_required",
          status: 403,
          message: "Consent was withdrawn before turn commit.",
          charged: false,
        };
      }

      failureReason = `commit_aborted:${commitRes.reason}`;
    }

    // 13C. Fallback path: discard unverified effects, release message hold & LLM budget cleanly, zero charge!
    collectedEffects = [];
    const fallbackText = getCheckedFallback(locale);
    const fallbackParts = buildMessageParts(fallbackText, []);
    await finishFailedBudget(failureReason);
    await store.failOrFallbackTurnAtomic({
      turnId,
      accountId: input.accountId,
      holdId,
      targetStatus: "fallback",
      assistantText: fallbackText,
      parts: fallbackParts,
      effects: [],
      failureReason,
      usageEventId: pendingBudgetCalls[0]?.usageId ?? null,
      costMicroUsd: 0,
    });

    return {
      kind: "completed",
      turnId,
      conversationId: conversation.id,
      status: "fallback",
      gateOutcome: "fallback",
      tier: "lc2",
      locale,
      dossierVersion: listing.dossierVersion,
      text: fallbackText,
      canonicalText: "",
      parts: fallbackParts,
      effects: [],
      charged: false,
      replayed: false,
    };
  } finally {
    clearTimeout(deadlineTimer);
    if (input.signal) {
      input.signal.removeEventListener("abort", onCallerAbort);
    }
  }
}

/**
 * Completion-only `ExpertExecution` wrapper for Atum Phase 3 (`@anka-ventures/expert-atum`, §5.1, §8.6):
 * `subscribe()` is a strict no-op so ZERO draft deltas ever leave the server before commit (I1).
 */
export function createCompletionOnlyExecution(
  scope: OrdinaryPrivateScope,
  run: () => Promise<string>,
): ExpertExecution {
  const completed: Promise<CompletedText> = run().then((text) =>
    Object.freeze({
      skillId: PUBLIC_PROPERTY_SKILL_ID,
      scope,
      text,
      repairCount: 0 as const,
    }),
  );

  return Object.freeze({
    completed,
    subscribe(): () => void {
      return () => undefined;
    },
  });
}
