/**
 * Conservative LLM pricing and micro-USD estimation utilities (§5.1, §9 D-4).
 *
 * All monetary amounts are tracked in integer micro-USD (1 USD = 1,000,000 microusd)
 * to eliminate floating-point drift in Postgres budget arithmetic.
 */

export const MICROUSD_PER_USD = 1_000_000;

/** Default daily caps per §9 D-4 ($3.00 global, $1.00 per listing / intake account). */
export const DEFAULT_GLOBAL_DAILY_CAP_MICROUSD = 3_000_000;
export const DEFAULT_LISTING_DAILY_CAP_MICROUSD = 1_000_000;

/** Default reservation TTL in seconds (§5.1, §6.2 T16). */
export const DEFAULT_BUDGET_TTL_SECONDS = 120;

/** Default 80% spend watchdog alert threshold (§6.2 T18). */
export const DEFAULT_BUDGET_ALERT_THRESHOLD_PCT = 80;

/**
 * Conservative fallback ceiling (micro-USD) used when an explicit route-level
 * unknown-cost estimate is requested outside an existing reservation ($0.05).
 */
export const DEFAULT_CONSERVATIVE_FALLBACK_MICROUSD = 50_000;

export interface ModelPricingEntry {
  /** USD per 1,000,000 input tokens (rounded conservatively upward). */
  readonly inputUsdPerMillionTokens: number;
  /** USD per 1,000,000 output tokens (rounded conservatively upward). */
  readonly outputUsdPerMillionTokens: number;
  /** Optional per-request overhead fee in micro-USD (e.g., provider surcharge). */
  readonly perCallFeeMicroUsd?: number;
  /** Conservative ceiling in micro-USD if provider omits cost/usage on a call. */
  readonly unknownCostFallbackMicroUsd: number;
}

/**
 * Approved default model pricing table (§5.1 routes).
 * Rates are intentionally conservative upper bounds so pre-call reservations
 * never under-reserve against actual provider billing.
 */
export const APPROVED_MODEL_PRICING: Readonly<
  Record<string, ModelPricingEntry>
> = {
  "openai/gpt-6-luna": {
    inputUsdPerMillionTokens: 2.5,
    outputUsdPerMillionTokens: 10.0,
    perCallFeeMicroUsd: 500,
    unknownCostFallbackMicroUsd: 50_000,
  },
  "google/gemini-3.8-flash": {
    inputUsdPerMillionTokens: 0.5,
    outputUsdPerMillionTokens: 3.0,
    perCallFeeMicroUsd: 200,
    unknownCostFallbackMicroUsd: 20_000,
  },
};

/**
 * Convert USD to integer micro-USD, rounding UP to avoid undercounting.
 */
export function usdToMicroUsdCeil(usd: number): number {
  if (!Number.isFinite(usd) || usd < 0) {
    throw new Error("usdToMicroUsdCeil: usd must be a finite non-negative number.");
  }
  return Math.ceil(usd * MICROUSD_PER_USD);
}

/**
 * Convert integer micro-USD to USD rounded to 6 decimal places for telemetry/display.
 */
export function microUsdToUsd(microUsd: number): number {
  if (!Number.isFinite(microUsd)) {
    throw new Error("microUsdToUsd: microUsd must be finite.");
  }
  return Number((microUsd / MICROUSD_PER_USD).toFixed(6));
}

export interface WorstCaseEstimateInput {
  modelRoute: string;
  maxInputTokens: number;
  maxOutputTokens: number;
  maxReasoningTokens?: number;
  /** Safety margin multiplier applied before ceiling (default 1.15 = +15%). */
  safetyMultiplier?: number;
  customPricing?: Readonly<Record<string, ModelPricingEntry>>;
}

/**
 * Compute a conservative rounded-up upper bound in micro-USD for a single physical
 * LLM dispatch before calling `takeLlmBudget` (§5.1).
 *
 * Fails closed (throws) when token bounds are missing/non-positive or the model
 * route has no approved pricing entry.
 */
export function estimateWorstCaseMicroUsd(
  input: WorstCaseEstimateInput,
): number {
  const route = input.modelRoute.trim();
  if (!route) {
    throw new Error("estimateWorstCaseMicroUsd: modelRoute is required.");
  }

  const pricing =
    input.customPricing?.[route] ?? APPROVED_MODEL_PRICING[route];
  if (!pricing) {
    throw new Error(
      `estimateWorstCaseMicroUsd: unapproved model route '${route}' has no pricing bound.`,
    );
  }

  if (
    !Number.isFinite(input.maxInputTokens) ||
    input.maxInputTokens <= 0 ||
    !Number.isFinite(input.maxOutputTokens) ||
    input.maxOutputTokens <= 0
  ) {
    throw new Error(
      "estimateWorstCaseMicroUsd: maxInputTokens and maxOutputTokens must be positive finite numbers.",
    );
  }

  const reasoningTokens = input.maxReasoningTokens ?? 0;
  if (!Number.isFinite(reasoningTokens) || reasoningTokens < 0) {
    throw new Error(
      "estimateWorstCaseMicroUsd: maxReasoningTokens must be non-negative.",
    );
  }

  const safetyMultiplier = input.safetyMultiplier ?? 1.15;
  if (!Number.isFinite(safetyMultiplier) || safetyMultiplier < 1) {
    throw new Error(
      "estimateWorstCaseMicroUsd: safetyMultiplier must be >= 1.",
    );
  }

  // Input/output USD per 1M tokens equals micro-USD per 1 token directly!
  const inputMicroUsd = input.maxInputTokens * pricing.inputUsdPerMillionTokens;
  const outputMicroUsd =
    (input.maxOutputTokens + reasoningTokens) *
    pricing.outputUsdPerMillionTokens;
  const feeMicroUsd = pricing.perCallFeeMicroUsd ?? 0;

  const estimated = Math.ceil(
    (inputMicroUsd + outputMicroUsd + feeMicroUsd) * safetyMultiplier,
  );

  // Guarantee at least 1 micro-USD so reservations are strictly positive.
  return Math.max(1, estimated);
}

/**
 * Compute actual micro-USD from provider-reported token counts when the provider
 * returns token usage without an explicit USD total.
 * Returns `null` if route pricing or token counts are unavailable (caller should
 * reconcile with `unknownCost: true`).
 */
export function computeActualMicroUsdFromTokens(input: {
  modelRoute: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  customPricing?: Readonly<Record<string, ModelPricingEntry>>;
}): number | null {
  const route = input.modelRoute.trim();
  const pricing =
    input.customPricing?.[route] ?? APPROVED_MODEL_PRICING[route];
  if (!pricing) return null;

  if (
    input.inputTokens == null ||
    input.outputTokens == null ||
    !Number.isFinite(input.inputTokens) ||
    !Number.isFinite(input.outputTokens) ||
    input.inputTokens < 0 ||
    input.outputTokens < 0
  ) {
    return null;
  }

  const rawMicroUsd =
    input.inputTokens * pricing.inputUsdPerMillionTokens +
    input.outputTokens * pricing.outputUsdPerMillionTokens +
    (pricing.perCallFeeMicroUsd ?? 0);

  return Math.ceil(rawMicroUsd);
}

/**
 * Resolve a conservative fallback micro-USD estimate when a provider returns
 * unknown cost or times out ambiguously.
 *
 * Honors `MIRA_BUDGET_CONSERVATIVE_FALLBACK_MICROUSD` if configured, and never
 * returns less than `reservedMicroUsd` (when provided) or 1 micro-USD.
 */
export function resolveConservativeUnknownCostMicroUsd(options?: {
  modelRoute?: string;
  reservedMicroUsd?: number | null;
  customPricing?: Readonly<Record<string, ModelPricingEntry>>;
}): number {
  const envRaw = process.env.MIRA_BUDGET_CONSERVATIVE_FALLBACK_MICROUSD?.trim();
  let envFallback = 0;
  if (envRaw) {
    const parsed = Number.parseInt(envRaw, 10);
    if (Number.isSafeInteger(parsed) && parsed > 0) {
      envFallback = parsed;
    }
  }

  const route = options?.modelRoute?.trim();
  const routePricing = route
    ? (options?.customPricing?.[route] ?? APPROVED_MODEL_PRICING[route])
    : undefined;

  const routeFallback =
    routePricing?.unknownCostFallbackMicroUsd ??
    DEFAULT_CONSERVATIVE_FALLBACK_MICROUSD;

  const reserved =
    options?.reservedMicroUsd != null &&
    Number.isFinite(options.reservedMicroUsd) &&
    options.reservedMicroUsd > 0
      ? Math.ceil(options.reservedMicroUsd)
      : 0;

  return Math.max(1, reserved, envFallback || routeFallback);
}
