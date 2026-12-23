import type { ChatMessagePart } from "@anka-ventures/expert-react";
import type { OpenRouterChatRequest } from "@anka-ventures/expert-runtime";
import type { FactState, ListingDossierV1, Locale, Provenance } from "@/lib/mira/types";

export type TurnSurface = "listing_public" | "intake";
export type TurnSkillId = "mira.listing" | "mira.intake";
export type TurnChannel = "web" | "atum";
export type TurnStatus = "admitted" | "committed" | "failed" | "fallback";
export type TurnGateOutcome = "passed" | "repaired" | "fallback";
export type TurnTier = "deterministic" | "lc2";

/**
 * URL-free host effect identifiers (§5.2, §8.6 Atum seam).
 * Effects are NEVER serialized into model prompts or model tool messages.
 */
export type HostEffect =
  | {
      readonly type: "tour.jump";
      readonly effect_id: string;
      readonly view_id: string;
      readonly label: string;
    }
  | {
      readonly type: "tour.open_photo";
      readonly effect_id: string;
      readonly photo_id: string;
      readonly view_id: string | null;
      readonly label: string;
    }
  | {
      readonly type: "fact.card";
      readonly field_key: string;
      readonly label: string;
      readonly state: "confirmed" | "excluded";
      readonly display: string;
      readonly provenance: Provenance;
      readonly provenance_label: string;
      readonly caveats: readonly string[];
    }
  | {
      readonly type: "calc.card";
      readonly calc_key: "move_in_total" | "monthly_total";
      readonly value: number;
      readonly currency: string;
      readonly display: string;
      readonly inputs: readonly string[];
      readonly caveats: readonly string[];
    }
  | {
      readonly type: "question.card";
      readonly question_id: string | null;
      readonly field_keys: readonly string[];
      readonly summary: string;
      readonly recorded: boolean;
    }
  | {
      readonly type: "lead.offer";
      readonly reason: "viewing" | "question" | "offer";
      readonly listing_slug: string;
      readonly view_id?: string | null;
    };

export type TokenKind = "fact" | "calc" | "unknown" | "faq" | "view" | "photo" | "caveat";

export interface ParsedToken {
  readonly raw: string;
  readonly kind: TokenKind;
  readonly key: string;
  readonly index: number;
}

export interface TurnToolEvidence {
  readonly factKeysSeen: ReadonlySet<string>;
  readonly calcKeysSeen: ReadonlySet<string>;
  readonly viewIdsSeen: ReadonlySet<string>;
  readonly photoIdsSeen: ReadonlySet<string>;
  readonly faqIdsSeen: ReadonlySet<string>;
  readonly recordedQuestionFieldKeys: ReadonlySet<string>;
}

export interface GateContext {
  readonly dossier: ListingDossierV1;
  readonly locale: Locale;
  readonly visitorText: string;
  readonly stage: "stage_a" | "stage_b";
  /** Turn-local evidence collected from validated tool calls. When omitted (e.g. direct unit checks), dossier state is authoritative. */
  readonly evidence?: TurnToolEvidence;
  /** Additional sensitive unit numbers / stack strings that must never appear outside tokens. */
  readonly sensitiveUnitStrings?: readonly string[];
}

export interface GateVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly repairHint: string | null;
  readonly tokens: readonly ParsedToken[];
  readonly autoFixDimensionCaveat: boolean;
}

export interface RenderedTokenTrace {
  readonly token: string;
  readonly kind: TokenKind;
  readonly key: string;
  readonly rendered: string;
  readonly numbers: readonly string[];
}

export interface RenderResult {
  readonly ok: boolean;
  readonly text: string;
  readonly canonicalText: string;
  readonly traces: readonly RenderedTokenTrace[];
  readonly errors: readonly string[];
}

export interface ModelDossierProjection {
  readonly schema: "mirasa.model-projection/1";
  readonly property_type: ListingDossierV1["property_type"];
  readonly property_sub_type: ListingDossierV1["property_sub_type"] | null;
  readonly version: number;
  readonly field_states: Readonly<Record<string, FactState>>;
  readonly available_calcs: readonly ("move_in_total" | "monthly_total")[];
  readonly tour_view_ids: readonly string[];
  readonly photo_count: number;
  readonly faq_ids: readonly string[];
}

export interface Lc2ToolCall {
  readonly id: string;
  readonly name: string;
  readonly argumentsJson: string;
}

export interface Lc2TransportResponse {
  readonly content: string;
  readonly toolCalls?: readonly Lc2ToolCall[];
  readonly usage?: {
    readonly promptTokens?: number;
    readonly completionTokens?: number;
    readonly cacheReadTokens?: number;
    readonly reasoningTokens?: number;
    readonly costUsd?: number | null;
  };
}

export interface Lc2ModelTransport {
  complete(
    request: OpenRouterChatRequest,
    context: {
      readonly stage: "writer" | "repair" | "localizer";
      readonly round: number;
      readonly signal?: AbortSignal;
    },
  ): Promise<Lc2TransportResponse>;
}

export interface ConversationRecord {
  readonly id: string;
  readonly accountId: string;
  readonly listingId: string | null;
  readonly draftId: string | null;
  readonly surface: TurnSurface;
  readonly skill: TurnSkillId;
  readonly locale: Locale;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastTurnAt: string | null;
}

export interface ConversationTurnRecord {
  readonly expired?: boolean;
  readonly id: string;
  readonly conversationId: string;
  readonly accountId: string;
  readonly listingId: string | null;
  readonly idempotencyKey: string;
  readonly inputHmacHex: string;
  readonly tier: TurnTier;
  readonly status: TurnStatus;
  readonly gateOutcome: TurnGateOutcome | null;
  readonly locale: Locale;
  readonly dossierVersion: number | null;
  readonly charged: boolean;
  readonly userTextRedacted: string | null;
  readonly canonicalText: string | null;
  readonly assistantText: string | null;
  readonly partsJson: readonly ChatMessagePart[] | null;
  readonly effectsJson: readonly HostEffect[] | null;
  readonly entitlementHoldId: string | null;
  readonly usageEventId: string | null;
  readonly costMicroUsd: number | null;
  readonly failureReason: string | null;
  readonly createdAt: string;
  readonly committedAt: string | null;
}

export interface HistoryTurnPair {
  readonly userTextRedacted: string;
  readonly canonicalText: string;
}

export interface PublicListingContext {
  readonly listingId: string;
  readonly slug: string;
  readonly status: "published";
  readonly dossierVersion: number;
  readonly dossier: ListingDossierV1;
  readonly unitPrecision: ListingDossierV1["unit_precision"];
}

export interface ExecuteMiraTurnInput {
  readonly accountId: string;
  /**
   * Verified Better Auth session token of the same account. Passed only to the
   * session-bound question RPC; never sent to a model, stored or logged. Without it
   * an escalated question is recorded anonymously.
   */
  readonly sessionToken?: string | null;
  readonly listingId?: string;
  readonly slug?: string;
  readonly conversationId?: string;
  readonly clientTurnId: string;
  /** SDK retry chain: points back to the original clientTurnId so retries share one idempotency key (§5.1). */
  readonly retryOf?: string;
  readonly text: string;
  readonly locale?: Locale;
  readonly channel?: TurnChannel;
  readonly signal?: AbortSignal;
  /** Optional explicit unit numbers known server-side to guarantee zero leakage in prompts or replies. */
  readonly extraSensitiveUnits?: readonly string[];
  /** When true, complete unambiguous Tier-0 lookups commit free without invoking LC2. Defaults to false for direct LC2 turns. */
  readonly allowTier0FastPath?: boolean;
}

export type ExecuteMiraTurnResult =
  | {
      readonly kind: "completed" | "replay";
      readonly turnId: string;
      readonly conversationId: string;
      readonly status: "committed" | "fallback";
      readonly gateOutcome: TurnGateOutcome;
      readonly tier: TurnTier;
      readonly locale: Locale;
      readonly dossierVersion: number;
      readonly text: string;
      readonly canonicalText: string;
      readonly parts: readonly ChatMessagePart[];
      readonly effects: readonly HostEffect[];
      readonly charged: boolean;
      readonly replayed: boolean;
      readonly resting?: boolean;
      readonly messagesRemaining?: number;
      readonly traces?: readonly RenderedTokenTrace[];
    }
  | {
      readonly kind: "refused";
      readonly code:
        | "unauthenticated"
        | "account_ineligible"
        | "consent_required"
        | "listing_not_found"
        | "conversation_forbidden"
        | "input_fingerprint_mismatch"
        | "turn_in_progress"
        | "turn_expired"
        | "stale_replay"
        | "quota_exhausted"
        | "aborted";
      readonly status: 401 | 403 | 404 | 409 | 429 | 499;
      readonly message: string;
      readonly charged: false;
    };
