import {
  buildOpenRouterChatRequest,
  parseOpenRouterAccounting,
  type OpenRouterChatRequest,
} from "@anka-ventures/expert-runtime";
import { PUBLIC_PROPERTY_TOOL_SCHEMAS } from "@/lib/mira/skills/public-property";
import type {
  Lc2ModelTransport,
  Lc2ToolCall,
  Lc2TransportResponse,
} from "./types";

export const DEFAULT_MIRA_WRITER_MODEL = "openai/gpt-6-luna";
export const DEFAULT_MIRA_REPAIR_MODEL = "google/gemini-3.8-flash";
export const DEFAULT_MIRA_LOCALIZER_MODEL = "google/gemini-3.8-flash";

/**
 * Byte-stable system prompt prefix for OpenRouter prompt caching (§5.1, I7).
 * NEVER interpolate per-listing or per-user dynamic text into this constant.
 */
export const MIRA_LISTING_SYSTEM_PROMPT_PREFIX = [
  "You are Mira, a calm, strictly grounded real-estate walkthrough assistant on Mirasa.",
  "Non-discretionary grounding rules:",
  "- Write your Stage A reply in clear, concise Vietnamese without any raw digits, currency words, or unit words outside canonical tokens.",
  "- Call `get_listing_facts` before citing any property fact, price, deposit, fee, or derived move-in total.",
  "- Refer to EVERY confirmed or excluded fact ONLY via its canonical `{{fact:<field_key>}}` token, derived totals via `{{calc:<calc_key>}}`, unknown or withheld fields via `{{unknown:<field_key>}}`, rooms via `{{view:<view_id>}}`, photos via `{{photo:<photo_id>}}`, and published FAQs via `{{faq:<faq_id>}}`.",
  "- Never write raw numbers, digits, percentages, area units, or currency labels outside tokens (do not even write '3D' — say 'không gian tương tác').",
  "- Never flip polarity: if a field is excluded (such as taxes and fees), state clearly via its token that it is not included.",
  "- Never guess, estimate typical building fees, promise negotiability, give legal/tax advice, or make guarantees.",
  "- For unknown fields or out-of-registry questions, state plainly via `{{unknown:<field_key>}}` that it is not listed and call `record_unanswered_question`.",
  "- For withheld fields or viewing/contact/negotiation requests, call `offer_lead_capture` and never expose owner contact details or unit numbers.",
  "- Call `list_tour_views` before `suggest_room_jump` or `suggest_photo`.",
].join("\n");

export function resolveWriterModel(): string {
  return process.env.MIRA_WRITER_MODEL?.trim() || DEFAULT_MIRA_WRITER_MODEL;
}

export function resolveRepairModel(): string {
  return process.env.MIRA_REPAIR_MODEL?.trim() || DEFAULT_MIRA_REPAIR_MODEL;
}

export function resolveLocalizerModel(): string {
  return (
    process.env.MIRA_LOCALIZER_MODEL?.trim() || DEFAULT_MIRA_LOCALIZER_MODEL
  );
}

/**
 * Build a zero-retention, no-fallback OpenRouter chat request using
 * `@anka-ventures/expert-runtime` (`buildOpenRouterChatRequest`, §5.1).
 * Automatically omits `temperature` for OpenAI reasoning models.
 */
export function buildMiraOpenRouterRequest(params: {
  readonly model: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly includeTools: boolean;
  readonly maxTokens: number;
  readonly effort?: "low" | "medium" | "high";
}): OpenRouterChatRequest {
  return buildOpenRouterChatRequest({
    model: params.model,
    messages: params.messages,
    ...(params.includeTools ? { tools: PUBLIC_PROPERTY_TOOL_SCHEMAS } : {}),
    ...(params.effort ? { reasoning: { effort: params.effort } } : {}),
    temperature: 0.1,
    maxTokens: params.maxTokens,
    zeroRetention: true,
    allowFallbacks: false,
    includeUsage: true,
  });
}

interface RawOpenRouterResponse {
  choices?: Array<{
    message?: {
      content?: string | null;
      tool_calls?: Array<{
        id: string;
        type: "function";
        function: { name: string; arguments: string };
      }>;
    };
  }>;
  usage?: Record<string, unknown>;
}

/**
 * Live OpenRouter transport with strict zero-retention routing headers.
 * Refuses to make any outbound network call unless BOTH `OPENROUTER_API_KEY`
 * is present AND `MIRA_ALLOW_LIVE_LLM === "1"` (fail-closed by default so
 * tests and offline runs NEVER trigger billable LLM requests).
 */
export function createOpenRouterTransport(options?: {
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly allowLive?: boolean;
  readonly fetchImpl?: typeof fetch;
}): Lc2ModelTransport {
  const fetchFn = options?.fetchImpl ?? fetch;

  return {
    async complete(request, context): Promise<Lc2TransportResponse> {
      const apiKey = options?.apiKey ?? process.env.OPENROUTER_API_KEY?.trim();
      const liveAllowed =
        options?.allowLive ?? process.env.MIRA_ALLOW_LIVE_LLM === "1";

      if (!liveAllowed || !apiKey) {
        throw new Error("live_llm_disabled_stub_required");
      }

      if (request.provider.data_collection !== "deny" || request.provider.allow_fallbacks) {
        throw new Error("openrouter_zero_retention_policy_violation");
      }

      const baseUrl = (
        options?.baseUrl ||
        process.env.OPENROUTER_BASE_URL ||
        "https://openrouter.ai/api/v1"
      ).replace(/\/+$/, "");

      const res = await fetchFn(`${baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
          "HTTP-Referer": process.env.APP_ORIGIN?.trim() || "https://mirasa.atumplatform.com",
          "X-Title": "Mirasa",
          "X-Data-Collection": "deny",
        },
        body: JSON.stringify(request),
        signal: context.signal,
      });

      if (!res.ok) {
        throw new Error(`openrouter_http_${res.status}`);
      }

      const raw = (await res.json()) as RawOpenRouterResponse;
      const accounting = parseOpenRouterAccounting(raw);
      const msg = raw.choices?.[0]?.message;

      const toolCalls: Lc2ToolCall[] = (msg?.tool_calls ?? []).map((tc) => ({
        id: tc.id,
        name: tc.function.name,
        argumentsJson: tc.function.arguments || "{}",
      }));

      return {
        content: (msg?.content ?? "").trim(),
        toolCalls,
        usage: {
          promptTokens: accounting.promptTokens,
          completionTokens: accounting.completionTokens,
          cacheReadTokens: accounting.cacheReadTokens,
          reasoningTokens: accounting.reasoningTokens,
          costUsd: accounting.costUsd,
        },
      };
    },
  };
}

/**
 * Default stub transport that fails closed cleanly when no test transport or
 * explicit live OpenRouter configuration is supplied.
 */
export function createDefaultSafeTransport(): Lc2ModelTransport {
  if (
    process.env.MIRA_ALLOW_LIVE_LLM === "1" &&
    Boolean(process.env.OPENROUTER_API_KEY?.trim())
  ) {
    return createOpenRouterTransport();
  }
  return {
    async complete(): Promise<Lc2TransportResponse> {
      throw new Error("lc2_transport_not_configured");
    },
  };
}

/**
 * Helper for tests: wraps a handler function and records EVERY outbound
 * `OpenRouterChatRequest` so tests can scan all model requests for zero
 * UI card payloads and zero unit numbers.
 */
export function createRecordingTransport(
  handler: Lc2ModelTransport["complete"],
): {
  readonly transport: Lc2ModelTransport;
  readonly capturedRequests: OpenRouterChatRequest[];
} {
  const capturedRequests: OpenRouterChatRequest[] = [];
  const transport: Lc2ModelTransport = {
    async complete(request, context) {
      capturedRequests.push(request);
      return handler(request, context);
    },
  };
  return { transport, capturedRequests };
}
