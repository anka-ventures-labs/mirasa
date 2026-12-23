import { createHash, randomUUID } from "node:crypto";
import type { ChatMessagePart } from "@anka-ventures/expert-react";
import {
  buildOpenRouterChatRequest,
  createExpertRuntime,
  defineSkill,
  type CompletedText,
  type OpenRouterChatRequest,
  type OrdinaryPrivateScope,
} from "@anka-ventures/expert-runtime";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";
import copyJson from "../../../../../contracts/copy.json";
import {
  computeActualMicroUsdFromTokens,
  estimateWorstCaseMicroUsd,
  resolveConservativeUnknownCostMicroUsd,
  usdToMicroUsdCeil,
} from "@/lib/budgets";
import { getPool } from "@/lib/db/pool";
import {
  ACTIVE_TOUR_JOB_STATUSES,
  createPgIntakeStore,
  getDraftDetail,
  INTAKE_INTENTS,
  INTAKE_UNIT_PRECISIONS,
  IntakeFieldEntrySchema,
  IntakeFloorSchema,
  IntakeServiceError,
  KNOWN_LISTING_FIELD_KEYS,
  PROPERTY_SUB_TYPES,
  PROPERTY_TYPES,
  saveDraftPatch,
  type DraftDetailView,
  type IntakeChecklistStep,
  type IntakeDraftPatch,
  type IntakeDraftPayload,
  type IntakeStore,
} from "@/lib/intake";
import {
  chatTurnScope,
  getAccountBalances,
  releaseEntitlement,
  reserveEntitlement,
  settleEntitlement,
} from "@/lib/ledger";
import { containsUnsafeHtml, foldVietnamese } from "@/lib/mira/normalize";
import type { Locale } from "@/lib/mira/types";
import {
  computeTurnIdempotencyKey,
  firstConversationId,
  computeTurnInputHmac,
  CORE_CONSENT_PURPOSE,
  createDefaultSafeTransport,
  createPgBudgetPort,
  DEFAULT_TURN_BUDGETS,
  detectPiiOrUnitLeak,
  getBudgetRestingNotice,
  getCheckedFallback,
  getQuotaExhaustedNotice,
  MAX_DRAFT_LENGTH,
  MAX_HISTORY_TURNS,
  MAX_TOOL_ROUNDS,
  MIRA_APP_ID,
  MIRA_CHAT_CONSENT_PURPOSE,
  redactForModelAndStorage,
  resolveLocalizerModel,
  resolveRepairModel,
  resolveWriterModel,
  stripUnitNumbers,
  type BudgetPort,
  type ConsentCheckResult,
  type ConversationRecord,
  type HistoryTurnPair,
  type Lc2ModelTransport,
  type Lc2TransportResponse,
  type TurnChannel,
  type TurnDeadlineBudgets,
  type TurnGateOutcome,
  type TurnStatus,
  type TurnTier,
} from "@/lib/turn";

export const INTAKE_SKILL_ID = "mira.intake" as const;

export const INTAKE_TOOL_NAMES = [
  "get_intake_checklist",
  "patch_intake_fields",
  "request_form_card",
  "check_submit_readiness",
] as const;

export type IntakeToolName = (typeof INTAKE_TOOL_NAMES)[number];

export const INTAKE_CARD_KINDS = [
  "location_unit",
  "pricing_terms",
  "media_upload",
  "rights_attestation",
  "review_submit",
] as const;

export type IntakeCardKind = (typeof INTAKE_CARD_KINDS)[number];

/**
 * Safe non-unit listing field keys that `patch_intake_fields` may persist.
 * Explicitly excludes `unit_number` (always collected directly via `location_unit` card).
 */
export const SAFE_INTAKE_TOOL_FIELD_KEYS = KNOWN_LISTING_FIELD_KEYS.filter(
  (k): k is Exclude<(typeof KNOWN_LISTING_FIELD_KEYS)[number], "unit_number"> =>
    k !== "unit_number",
);

const SAFE_INTAKE_TOOL_FIELD_KEY_SET: ReadonlySet<string> = new Set(
  SAFE_INTAKE_TOOL_FIELD_KEYS,
);

const SAFE_FIELD_KEY_SCHEMA = z
  .string()
  .trim()
  .refine(
    (k) => SAFE_INTAKE_TOOL_FIELD_KEY_SET.has(k),
    "Unsupported or restricted intake field key",
  );

export const getIntakeChecklistInputSchema = z
  .object({
    draft_id: z.string().uuid(),
  })
  .strict();

export const safeIntakeToolSiteSchema = z
  .object({
    address: z.string().trim().max(240).nullable().optional(),
    building: z.string().trim().max(120).nullable().optional(),
    floor: IntakeFloorSchema.nullable().optional(),
    city: z.string().trim().max(120).nullable().optional(),
    development: z.string().trim().max(160).nullable().optional(),
    tower: z.string().trim().max(64).nullable().optional(),
    district: z.string().trim().max(120).nullable().optional(),
    ward: z.string().trim().max(120).nullable().optional(),
  })
  .strict();

export const safeIntakeToolPublicationSchema = z
  .object({
    unit_precision: z.enum(INTAKE_UNIT_PRECISIONS).optional(),
  })
  .strict();

export const safeIntakeToolPatchSchema = z
  .object({
    intent: z.enum(INTAKE_INTENTS).optional(),
    property_type: z.enum(PROPERTY_TYPES).optional(),
    property_sub_type: z.enum(PROPERTY_SUB_TYPES).nullable().optional(),
    site: safeIntakeToolSiteSchema.optional(),
    fields: z
      .record(
        SAFE_FIELD_KEY_SCHEMA,
        z.union([IntakeFieldEntrySchema, z.null()]),
      )
      .optional(),
    renovation_notes: z.string().trim().max(2000).nullable().optional(),
    publication: safeIntakeToolPublicationSchema.optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, {
    message: "Patch must contain at least one field to update.",
  });

export const patchIntakeFieldsInputSchema = z
  .object({
    draft_id: z.string().uuid(),
    patch: safeIntakeToolPatchSchema,
  })
  .strict();

export const requestFormCardInputSchema = z
  .object({
    card_kind: z.enum(INTAKE_CARD_KINDS),
  })
  .strict();

export const checkSubmitReadinessInputSchema = z
  .object({
    draft_id: z.string().uuid(),
  })
  .strict();

/**
 * OpenRouter / OpenAI function-calling schemas for the 4 bounded `mira.intake` tools (§5.4, §8.4 C3).
 */
export const INTAKE_TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: "get_intake_checklist",
      description:
        "Inspect redacted intake checklist progress (missing required items, site field presence flags, media counts by kind, warnings). Never returns exact unit numbers or PII.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          draft_id: {
            type: "string",
            description: "UUID of the current open intake draft.",
          },
        },
        required: ["draft_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "patch_intake_fields",
      description:
        "Validate and persist safe non-unit listing fields (intent, pricing/terms, development/building/city/tower/floor, usable area, renovation notes, unit privacy precision). NEVER pass exact unit numbers, unit_number, rights attestation, or PII here; use request_form_card instead.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          draft_id: {
            type: "string",
            description: "UUID of the current open intake draft.",
          },
          patch: {
            type: "object",
            additionalProperties: false,
            properties: {
              intent: { type: "string", enum: ["rent", "sale"] },
              property_type: {
                type: "string",
                enum: ["ResidentialLease", "Residential"],
              },
              property_sub_type: {
                type: ["string", "null"],
                enum: [
                  "Apartment",
                  "Condominium",
                  "Townhouse",
                  "SingleFamilyResidence",
                  null,
                ],
              },
              site: {
                type: "object",
                additionalProperties: false,
                properties: {
                  address: { type: ["string", "null"] },
                  building: { type: ["string", "null"] },
                  floor: { type: ["integer", "string", "null"] },
                  city: { type: ["string", "null"] },
                  development: { type: ["string", "null"] },
                  tower: { type: ["string", "null"] },
                  district: { type: ["string", "null"] },
                  ward: { type: ["string", "null"] },
                },
              },
              fields: {
                type: "object",
                description:
                  "Safe RESO/VN listing field updates keyed by field key (excluding unit_number).",
              },
              renovation_notes: { type: ["string", "null"] },
              publication: {
                type: "object",
                additionalProperties: false,
                properties: {
                  unit_precision: {
                    type: "string",
                    enum: ["exact", "floor_band", "building_only", "hidden"],
                  },
                },
              },
            },
          },
        },
        required: ["draft_id", "patch"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "request_form_card",
      description:
        "Prompt the host UI to render a structured direct-entry card so the broker/landlord can enter sensitive location/unit data, pricing/terms, media uploads, rights attestation, or final review & submit.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          card_kind: {
            type: "string",
            enum: [
              "location_unit",
              "pricing_terms",
              "media_upload",
              "rights_attestation",
              "review_submit",
            ],
            description: "Which structured direct-entry card to present.",
          },
        },
        required: ["card_kind"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "check_submit_readiness",
      description:
        "Deterministically check whether all required location fields, media, rights attestation, active-job limit, and tour_credit balance are ready for submission. Never submits the job automatically.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          draft_id: {
            type: "string",
            description: "UUID of the current open intake draft.",
          },
        },
        required: ["draft_id"],
      },
    },
  },
] as const;

/**
 * Byte-stable system prompt prefix for `mira.intake` prompt caching (§5.1 I7, §5.4).
 * NEVER interpolate draft-specific data, example unit codes, emails, or phone numbers here.
 */
export const MIRA_INTAKE_SYSTEM_PROMPT_PREFIX = [
  "You are Mira, Mirasa's calm, structured listing intake assistant helping brokers and landlords prepare an apartment for 3D tour reconstruction.",
  "Follow the exact intake checklist order:",
  "1. Location (development or street address, city, tower/building, floor, and exact unit including any letter suffix) — ask for missing location fields together in a single turn. NEVER ask the user to type the exact unit number in chat; ALWAYS call `request_form_card` with `location_unit` so the exact unit is entered directly in the private form card.",
  "2. Media checklist — request room photos (including both bathrooms), one slow continuous walkthrough video pausing briefly at each doorway and walking the reverse route while minding mirrors, and an existing floor plan if available. Missing optional assets never block progress; call `request_form_card` with `media_upload`.",
  "3. Property details & terms — intent (rent or sale), price, deposit, advance payment, taxes/fees inclusion and responsibility note, usable area, bedrooms/bathrooms, furnishing, and renovation notes. Persist only safe non-unit fields via `patch_intake_fields` or show `pricing_terms`. Anything left blank stays 'not listed yet' rather than guessed.",
  "4. Privacy & rights attestation — explain public unit precision (default floor band for brokers) and show `rights_attestation` when needed. Never attest rights on the user's behalf.",
  "5. Review & submission — call `check_submit_readiness` before inviting final review, then call `request_form_card` with `review_submit`. NEVER claim to have submitted or published the listing automatically; the user always confirms and clicks submit directly.",
  "Non-discretionary rules:",
  "- Write your Stage A reply in clear, concise Vietnamese.",
  "- NEVER repeat or write exact unit numbers, tower-unit codes, phone numbers, emails, URLs, or internal tool names.",
  "- NEVER make legal/tax advice, guarantees, or promises about turnaround or approval.",
].join("\n");

/**
 * URL-free host UI card cue emitted by `request_form_card` (§5.2, §5.4).
 * NEVER serialized into model prompts, tool messages, or conversation history.
 */
export interface IntakeFormCardEffect {
  readonly type: "intake.form_card";
  readonly effect_id: string;
  readonly card_kind: IntakeCardKind;
  readonly draft_id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly step: IntakeChecklistStep;
  readonly missing: readonly string[];
}

export type IntakeHostEffect = IntakeFormCardEffect;

export interface IntakeToolResult {
  readonly ok: boolean;
  readonly toModel: Record<string, unknown>;
  readonly effects: readonly IntakeHostEffect[];
}

export interface IntakeToolContext {
  readonly turnId: string;
  readonly accountId: string;
  readonly draftId: string;
  readonly locale: Locale;
  readonly intakeStore: IntakeStore;
  readonly getTourCreditBalance: (accountId: string) => Promise<number>;
  readonly extraSensitiveUnits?: readonly string[];
}

interface IntakeCopyCards {
  readonly location_card: { readonly title: string; readonly subtitle: string };
  readonly media_card: { readonly title: string; readonly subtitle: string };
  readonly terms_card: { readonly title: string; readonly subtitle: string };
  readonly review_card: {
    readonly title: string;
    readonly rights_attestation_title: string;
    readonly rights_attestation_body: string;
    readonly credit_hold_note: string;
  };
}

const INTAKE_COPY_BY_LOCALE = copyJson.locales as unknown as Record<
  Locale,
  { readonly intake: IntakeCopyCards }
>;

function resolveCardCopy(
  cardKind: IntakeCardKind,
  locale: Locale,
): { title: string; subtitle: string } {
  const intakeCopy =
    (INTAKE_COPY_BY_LOCALE[locale] ?? INTAKE_COPY_BY_LOCALE.vi).intake;
  switch (cardKind) {
    case "location_unit":
      return {
        title: intakeCopy.location_card.title,
        subtitle: intakeCopy.location_card.subtitle,
      };
    case "pricing_terms":
      return {
        title: intakeCopy.terms_card.title,
        subtitle: intakeCopy.terms_card.subtitle,
      };
    case "media_upload":
      return {
        title: intakeCopy.media_card.title,
        subtitle: intakeCopy.media_card.subtitle,
      };
    case "rights_attestation":
      return {
        title: intakeCopy.review_card.rights_attestation_title,
        subtitle: intakeCopy.review_card.rights_attestation_body,
      };
    case "review_submit":
      return {
        title: intakeCopy.review_card.title,
        subtitle: intakeCopy.review_card.credit_hold_note,
      };
  }
}

function deterministicEffectId(
  turnId: string,
  kind: string,
  targetId: string,
): string {
  return `eff_${createHash("sha256")
    .update(`${turnId}:${kind}:${targetId}`)
    .digest("hex")
    .slice(0, 16)}`;
}

// ---------------------------------------------------------------------------
// Strict Unit-Number & PII Redaction for Intake (§5.1, §5.4, §8.4 Slice C3)
// ---------------------------------------------------------------------------

const UUID_RE =
  /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/**
 * Extended unit label matcher covering Vietnamese/English intake phrasings such as
 * "căn hộ 1615B", "apartment 1615", "unit is 12A05", "số căn là 1615", "phòng 1615B".
 * Negative lookahead avoids stripping legitimate metrics ("căn hộ 75 m2", "căn hộ 15 triệu").
 */
const INTAKE_EXTENDED_UNIT_LABEL_RE =
  /(?<![\p{L}\d])(?:mã\s+căn\s+hộ|ma\s+can\s+ho|mã\s+căn|ma\s+can|số\s+căn\s+hộ|so\s+can\s+ho|số\s+căn|so\s+can|căn\s+hộ|can\s+ho|căn\s+số|can\s+so|căn|can|unit\s+number|unit|apartment|apt\.?|suite|phòng\s+số|phong\s+so|phòng|phong|số\s+nhà|so\s+nha|trục\s+căn|truc\s+can|trục|truc|stack)(?:\s+(?:is|là|la|số|so))?\s*[:#-]?\s*(?:[A-Za-z]{1,4}\d{0,2}[-.]?)?\d{2,4}[A-Za-z]?\d{0,2}(?!\s*(?:m2|m²|sqm|mét|met|triệu|trieu|tr\b|tỷ|ty\b|tỉ|ti\b|vnd|vnđ|đồng|dong|usd|phòng|phong|pn\b|wc\b|vs\b|br\b|tháng|thang|năm|nam|tầng|tang|km\b|phút|phut|%|ảnh|anh|video|mb\b|gb\b))(?![\p{L}\d])/giu;

/**
 * Tower-unit codes like "ZR3-1615", "A2-1615B", "B1.0812", "T05-12A05".
 */
const INTAKE_TOWER_UNIT_RE =
  /(?<![\p{L}\d])[A-Za-z]{1,4}\d{0,2}[-.]\d{3,4}[A-Za-z]?(?![\p{L}\d])/gu;

/**
 * Bare alphanumeric unit identifiers like "1615B", "0812A", "12A05", "16B15".
 * Excludes video resolutions (480p/720p/1080p/2160p) and metric/currency suffixes.
 */
const INTAKE_BARE_ALNUM_UNIT_RE =
  /(?<![\p{L}\d])(?:(?!480p\b|720p\b|1080p\b|2160p\b)\d{3,4}[A-Ha-h]|\d{1,2}[A-Za-z]\d{2,3})(?![\p{L}\d])/gu;

/**
 * Collect all sensitive unit variants from an intake draft payload so that
 * even a unit already saved directly into the draft NEVER leaks into model prompts,
 * tool outputs, history, or replies.
 */
export function collectSensitiveUnitsFromDraft(
  payload: IntakeDraftPayload | null | undefined,
  extra?: readonly string[],
): string[] {
  const result = new Set<string>();
  const site = payload?.site;

  const rawUnit = typeof site?.unit === "string" ? site.unit.trim() : "";
  if (rawUnit.length >= 2) {
    result.add(rawUnit);

    const tower = typeof site?.tower === "string" ? site.tower.trim() : "";
    if (tower.length >= 1) {
      result.add(`${tower}-${rawUnit}`);
      result.add(`${tower}.${rawUnit}`);
      result.add(`${tower} ${rawUnit}`);
      result.add(`${tower}${rawUnit}`);
    }

    const building =
      typeof site?.building === "string" ? site.building.trim() : "";
    if (building.length >= 1) {
      result.add(`${building}-${rawUnit}`);
      result.add(`${building} ${rawUnit}`);
    }
  }

  const unitField = payload?.fields?.unit_number;
  if (
    unitField &&
    unitField.state === "confirmed" &&
    typeof unitField.value === "string" &&
    unitField.value.trim().length >= 2
  ) {
    result.add(unitField.value.trim());
  }

  const slugHint = payload?.publication?.slug_hint?.trim();
  if (slugHint && /[a-z]+\d*-\d{3,4}[a-z]?/i.test(slugHint)) {
    result.add(slugHint);
    const suffixMatch = /-(\d{3,4}[a-z]?)$/i.exec(slugHint);
    if (suffixMatch?.[1]) {
      result.add(suffixMatch[1]);
    }
  }

  if (extra) {
    for (const item of extra) {
      const trimmed = item.trim();
      if (trimmed.length >= 2) result.add(trimmed);
    }
  }

  // Match longest variants first (e.g. "ZR3-1615" before "1615")
  return [...result].sort((a, b) => b.length - a.length);
}

/**
 * Redact PII + exact unit strings + intake-specific alphanumeric unit patterns
 * (e.g. `ZR3-1615`, `1615B`, `12A05`, `căn 1615`) BEFORE storage or model egress.
 */
export function redactIntakeText(
  input: string,
  options: {
    readonly sensitiveUnitStrings?: readonly string[];
    readonly maxLength?: number;
  } = {},
): {
  readonly text: string;
  readonly redactedPii: boolean;
  readonly redactedUnit: boolean;
  readonly kinds: readonly string[];
} {
  const base = redactForModelAndStorage(input, {
    sensitiveUnitStrings: options.sensitiveUnitStrings,
    maxLength: options.maxLength ?? 1000,
  });

  let text = base.text;
  let redactedUnit = base.redactedUnit;
  const kinds = new Set<string>(base.kinds);

  const afterLabel = text.replace(INTAKE_EXTENDED_UNIT_LABEL_RE, "[unit]");
  if (afterLabel !== text) {
    redactedUnit = true;
    kinds.add("unit_number");
    text = afterLabel;
  }

  const afterTower = text.replace(INTAKE_TOWER_UNIT_RE, "[unit]");
  if (afterTower !== text) {
    redactedUnit = true;
    kinds.add("unit_number");
    text = afterTower;
  }

  const afterBareAlnum = text.replace(INTAKE_BARE_ALNUM_UNIT_RE, "[unit]");
  if (afterBareAlnum !== text) {
    redactedUnit = true;
    kinds.add("unit_number");
    text = afterBareAlnum;
  }

  // Re-run B3 unit strip in case normalization uncovered a draft unit token
  const secondPass = stripUnitNumbers(text, options.sensitiveUnitStrings ?? []);
  if (secondPass.redacted) {
    redactedUnit = true;
    kinds.add("unit_number");
    text = secondPass.text;
  }

  text = text.replace(/\s+/g, " ").trim();
  const maxLength = options.maxLength ?? 500;
  if (text.length > maxLength) {
    text = text.slice(0, maxLength).trim();
  }

  return {
    text,
    redactedPii: base.redactedPii,
    redactedUnit,
    kinds: [...kinds],
  };
}

/**
 * Detect any PII or sensitive unit leak in prose, tool patch values, or serialized model requests.
 * Strips valid UUIDs first so random UUID segments never cause false positives against 4-digit unit strings.
 */
export function detectIntakeSensitiveLeak(
  text: string,
  sensitiveUnitStrings: readonly string[] = [],
): string[] {
  const withoutUuids = text.replace(UUID_RE, " ");
  const leaks = new Set<string>(
    detectPiiOrUnitLeak(withoutUuids, sensitiveUnitStrings),
  );

  if (INTAKE_EXTENDED_UNIT_LABEL_RE.test(withoutUuids)) {
    leaks.add("unit_label_pattern");
  }
  INTAKE_EXTENDED_UNIT_LABEL_RE.lastIndex = 0;

  if (INTAKE_TOWER_UNIT_RE.test(withoutUuids)) {
    leaks.add("tower_unit_pattern");
  }
  INTAKE_TOWER_UNIT_RE.lastIndex = 0;

  if (INTAKE_BARE_ALNUM_UNIT_RE.test(withoutUuids)) {
    leaks.add("alnum_unit_pattern");
  }
  INTAKE_BARE_ALNUM_UNIT_RE.lastIndex = 0;

  return [...leaks];
}

function collectStringsRecursive(value: unknown, out: string[]): void {
  if (typeof value === "string") {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStringsRecursive(item, out);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const v of Object.values(value)) {
      collectStringsRecursive(v, out);
    }
  }
}

function redactJsonValueStrings(
  value: unknown,
  sensitiveUnits: readonly string[],
): unknown {
  if (typeof value === "string") {
    return redactIntakeText(value, {
      sensitiveUnitStrings: sensitiveUnits,
      maxLength: 2000,
    }).text;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactJsonValueStrings(item, sensitiveUnits));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = redactJsonValueStrings(v, sensitiveUnits);
    }
    return out;
  }
  return value;
}

/**
 * Fail-closed egress assertion executed right BEFORE every physical model call.
 * Guarantees zero exact unit numbers, zero PII, and zero UI card payloads ever leave the host.
 */
function assertIntakeModelRequestClean(
  request: OpenRouterChatRequest,
  sensitiveUnits: readonly string[],
): void {
  const serialized = JSON.stringify(request);
  if (serialized.includes('"intake.form_card"')) {
    throw new Error("egress_guard_ui_card_leak");
  }
  const leaks = detectIntakeSensitiveLeak(serialized, sensitiveUnits);
  if (leaks.length > 0) {
    throw new Error(`egress_guard_sensitive_leak:${leaks.join(",")}`);
  }
}

// ---------------------------------------------------------------------------
// Strict Redacted Model Projection (§5.1, §5.4)
// ---------------------------------------------------------------------------

export interface RedactedIntakeChecklistSummary {
  readonly schema: "mirasa.intake-projection/1";
  readonly draft_id: string;
  readonly draft_status: string;
  readonly step: IntakeChecklistStep;
  readonly pipeline_step: "collect_location" | "lookup_plan";
  readonly ready_to_submit: boolean;
  readonly missing: readonly string[];
  readonly missing_location_fields: readonly string[];
  readonly warnings: readonly string[];
  readonly request_if_available: readonly string[];
  readonly intent: "rent" | "sale" | null;
  readonly property_type: "ResidentialLease" | "Residential" | null;
  readonly property_sub_type: string | null;
  readonly unit_precision: string;
  readonly site_presence: {
    readonly address: "provided" | "missing";
    readonly building: "provided" | "missing";
    readonly floor: "provided" | "missing";
    readonly unit: "provided" | "missing";
    readonly city: "provided" | "missing";
    readonly development: "provided" | "missing";
    readonly tower: "provided" | "missing";
    readonly district: "provided" | "missing";
    readonly ward: "provided" | "missing";
  };
  readonly filled_fields: Readonly<Record<string, "confirmed" | "excluded">>;
  readonly has_renovation_notes: boolean;
  readonly rights_attested: boolean;
  readonly media_counts: {
    readonly photo: number;
    readonly video: number;
    readonly document: number;
  };
}

function presence(val: unknown): "provided" | "missing" {
  if (val === null || val === undefined) return "missing";
  if (typeof val === "string") {
    return val.trim().length > 0 ? "provided" : "missing";
  }
  return "provided";
}

/**
 * Build a strictly redacted checklist summary for the model (`toModel` & system projection).
 * Exposes ONLY presence flags, field state labels, media counts, and checklist status.
 * NEVER exposes exact `unit`, raw address/building text, renovation notes, S3 keys, filenames, or PII.
 */
export function buildRedactedChecklistSummary(
  detail: DraftDetailView,
): RedactedIntakeChecklistSummary {
  const payload = detail.draft.payload;
  const site = payload.site ?? {};
  const checklist = detail.checklist;

  const filledFields: Record<string, "confirmed" | "excluded"> = {};
  for (const key of Object.keys(payload.fields ?? {}).sort()) {
    if (key === "unit_number") continue; // NEVER expose exact unit field to model
    const entry = payload.fields?.[key];
    if (!entry) continue;
    filledFields[key] = entry.state;
  }

  const requestIfAvailable: string[] = [];
  if (checklist.mediaCounts.photo < 1) requestIfAvailable.push("photos");
  if (checklist.mediaCounts.video < 1) requestIfAvailable.push("videos");
  if (checklist.mediaCounts.document < 1) requestIfAvailable.push("floor_plan");

  const pipelineStep: "collect_location" | "lookup_plan" =
    checklist.missingLocationFields.length > 0 ||
    checklist.missing.includes("site.address_must_exclude_unit")
      ? "collect_location"
      : "lookup_plan";

  return {
    schema: "mirasa.intake-projection/1",
    draft_id: detail.draft.id,
    draft_status: detail.draft.status,
    step: checklist.step,
    pipeline_step: pipelineStep,
    ready_to_submit: checklist.readyToSubmit,
    missing: [...checklist.missing],
    missing_location_fields: [...checklist.missingLocationFields],
    warnings: [...checklist.warnings],
    request_if_available: requestIfAvailable,
    intent: payload.intent ?? null,
    property_type: payload.property_type ?? null,
    property_sub_type: payload.property_sub_type ?? null,
    unit_precision: payload.publication?.unit_precision ?? "floor_band",
    site_presence: {
      address: presence(site.address),
      building: presence(site.building),
      floor: presence(site.floor),
      unit: presence(site.unit),
      city: presence(site.city),
      development: presence(site.development),
      tower: presence(site.tower),
      district: presence(site.district),
      ward: presence(site.ward),
    },
    filled_fields: filledFields,
    has_renovation_notes: Boolean(
      payload.renovation_notes && payload.renovation_notes.trim().length > 0,
    ),
    rights_attested: payload.attestation?.rights_attested === true,
    media_counts: {
      photo: checklist.mediaCounts.photo,
      video: checklist.mediaCounts.video,
      document: checklist.mediaCounts.document,
    },
  };
}

// ---------------------------------------------------------------------------
// 4 Validated Tools (`mira.intake`, §5.4, §8.4 Slice C3)
// ---------------------------------------------------------------------------

function inspectForbiddenRawPatchKeys(rawArgs: unknown): string | null {
  if (!rawArgs || typeof rawArgs !== "object") return null;
  const patch = (rawArgs as Record<string, unknown>).patch;
  if (!patch || typeof patch !== "object") return null;
  const patchObj = patch as Record<string, unknown>;

  if (patchObj.site && typeof patchObj.site === "object") {
    if ("unit" in (patchObj.site as Record<string, unknown>)) {
      return "exact_unit_forbidden";
    }
  }
  if (patchObj.fields && typeof patchObj.fields === "object") {
    if ("unit_number" in (patchObj.fields as Record<string, unknown>)) {
      return "exact_unit_forbidden";
    }
  }
  if ("attestation" in patchObj) {
    return "attestation_forbidden_in_model_tool";
  }
  if (patchObj.publication && typeof patchObj.publication === "object") {
    if ("slug_hint" in (patchObj.publication as Record<string, unknown>)) {
      return "slug_hint_forbidden_in_model_tool";
    }
  }
  return null;
}

export async function executeIntakeTool(
  toolName: string,
  rawArgs: unknown,
  ctx: IntakeToolContext,
): Promise<IntakeToolResult> {
  switch (toolName as IntakeToolName) {
    case "get_intake_checklist": {
      const parsed = getIntakeChecklistInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }
      if (parsed.data.draft_id !== ctx.draftId) {
        return {
          ok: false,
          toModel: { ok: false, reason: "draft_id_mismatch" },
          effects: [],
        };
      }

      try {
        const detail = await getDraftDetail(
          { accountId: ctx.accountId, draftId: ctx.draftId },
          { store: ctx.intakeStore },
        );
        return {
          ok: true,
          toModel: {
            ok: true,
            checklist: buildRedactedChecklistSummary(detail),
          },
          effects: [],
        };
      } catch (err) {
        const code = err instanceof IntakeServiceError ? err.code : "draft_read_failed";
        return {
          ok: false,
          toModel: { ok: false, reason: code },
          effects: [],
        };
      }
    }

    case "patch_intake_fields": {
      // Explicit first-line check so exact-unit or attestation write attempts
      // return an unmistakable machine reason before general Zod parsing.
      const forbiddenReason = inspectForbiddenRawPatchKeys(rawArgs);
      if (forbiddenReason) {
        return {
          ok: false,
          toModel: {
            ok: false,
            reason: forbiddenReason,
            required_card:
              forbiddenReason === "attestation_forbidden_in_model_tool"
                ? "rights_attestation"
                : "location_unit",
          },
          effects: [],
        };
      }

      const parsed = patchIntakeFieldsInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }
      if (parsed.data.draft_id !== ctx.draftId) {
        return {
          ok: false,
          toModel: { ok: false, reason: "draft_id_mismatch" },
          effects: [],
        };
      }

      // Load current draft to collect any already-saved exact unit string for leak scanning
      let existingDetail: DraftDetailView;
      try {
        existingDetail = await getDraftDetail(
          { accountId: ctx.accountId, draftId: ctx.draftId },
          { store: ctx.intakeStore },
        );
      } catch (err) {
        const code = err instanceof IntakeServiceError ? err.code : "draft_read_failed";
        return {
          ok: false,
          toModel: { ok: false, reason: code },
          effects: [],
        };
      }

      const sensitiveUnits = collectSensitiveUnitsFromDraft(
        existingDetail.draft.payload,
        ctx.extraSensitiveUnits,
      );

      // Scan every string in the proposed patch for exact units or PII
      const stringsToScan: string[] = [];
      collectStringsRecursive(parsed.data.patch, stringsToScan);
      for (const s of stringsToScan) {
        const leaks = detectIntakeSensitiveLeak(s, sensitiveUnits);
        if (leaks.length > 0) {
          return {
            ok: false,
            toModel: {
              ok: false,
              reason: "sensitive_unit_or_pii_rejected",
              required_card: "location_unit",
            },
            effects: [],
          };
        }
      }

      try {
        const updated = await saveDraftPatch(
          {
            accountId: ctx.accountId,
            draftId: ctx.draftId,
            patch: parsed.data.patch as IntakeDraftPatch,
          },
          { store: ctx.intakeStore },
        );
        return {
          ok: true,
          toModel: {
            ok: true,
            updated_sections: Object.keys(parsed.data.patch).sort(),
            checklist: buildRedactedChecklistSummary(updated),
          },
          effects: [],
        };
      } catch (err) {
        const code = err instanceof IntakeServiceError ? err.code : "draft_patch_failed";
        return {
          ok: false,
          toModel: { ok: false, reason: code },
          effects: [],
        };
      }
    }

    case "request_form_card": {
      const parsed = requestFormCardInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }

      let step: IntakeChecklistStep = "collect_location";
      let missing: readonly string[] = [];
      try {
        const detail = await getDraftDetail(
          { accountId: ctx.accountId, draftId: ctx.draftId },
          { store: ctx.intakeStore },
        );
        step = detail.checklist.step;
        missing = detail.checklist.missing;
      } catch {
        // Keep safe defaults
      }

      const cardCopy = resolveCardCopy(parsed.data.card_kind, ctx.locale);

      // STRICT FACT/CARD SEPARATION (I4): `toModel` carries only compact confirmation;
      // card title/subtitle/UI metadata live strictly in `effects`.
      return {
        ok: true,
        toModel: {
          ok: true,
          card_kind: parsed.data.card_kind,
          state: "card_requested",
        },
        effects: [
          {
            type: "intake.form_card",
            effect_id: deterministicEffectId(
              ctx.turnId,
              "intake.form_card",
              parsed.data.card_kind,
            ),
            card_kind: parsed.data.card_kind,
            draft_id: ctx.draftId,
            title: cardCopy.title,
            subtitle: cardCopy.subtitle,
            step,
            missing: [...missing],
          },
        ],
      };
    }

    case "check_submit_readiness": {
      const parsed = checkSubmitReadinessInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }
      if (parsed.data.draft_id !== ctx.draftId) {
        return {
          ok: false,
          toModel: { ok: false, reason: "draft_id_mismatch" },
          effects: [],
        };
      }

      try {
        const detail = await getDraftDetail(
          { accountId: ctx.accountId, draftId: ctx.draftId },
          { store: ctx.intakeStore },
        );
        const [jobs, tourCreditsAvailable] = await Promise.all([
          ctx.intakeStore.listJobsByAccount(ctx.accountId),
          ctx.getTourCreditBalance(ctx.accountId),
        ]);

        const hasActiveJob = jobs.some((j) =>
          ACTIVE_TOUR_JOB_STATUSES.includes(j.status),
        );
        const hasTourCredit = tourCreditsAvailable >= 1;
        const draftIsOpen = detail.draft.status === "open";
        const checklistReady = detail.checklist.readyToSubmit;

        const blockers: string[] = [...detail.checklist.missing];
        if (!draftIsOpen) blockers.push("draft_not_open");
        if (hasActiveJob) blockers.push("active_job_exists");
        if (!hasTourCredit) blockers.push("insufficient_tour_credits");

        const readyToSubmit =
          draftIsOpen && checklistReady && hasTourCredit && !hasActiveJob;

        let recommendedCard: IntakeCardKind | null = null;
        if (
          detail.checklist.missingLocationFields.length > 0 ||
          detail.checklist.missing.includes("site.address_must_exclude_unit")
        ) {
          recommendedCard = "location_unit";
        } else if (detail.checklist.mediaCounts.photo < 1) {
          recommendedCard = "media_upload";
        } else if (detail.draft.payload.attestation?.rights_attested !== true) {
          recommendedCard = "rights_attestation";
        } else if (readyToSubmit) {
          recommendedCard = "review_submit";
        }

        // Deterministic readiness report ONLY — NEVER auto-submits!
        return {
          ok: true,
          toModel: {
            ok: true,
            ready_to_submit: readyToSubmit,
            draft_status: detail.draft.status,
            checklist_step: detail.checklist.step,
            missing: [...detail.checklist.missing],
            warnings: [...detail.checklist.warnings],
            media_counts: { ...detail.checklist.mediaCounts },
            rights_attested:
              detail.draft.payload.attestation?.rights_attested === true,
            tour_credits_available: tourCreditsAvailable,
            has_tour_credit: hasTourCredit,
            has_active_job: hasActiveJob,
            blockers,
            recommended_card: recommendedCard,
            auto_submitted: false,
            requires_direct_user_submit: true,
          },
          effects: [],
        };
      } catch (err) {
        const code = err instanceof IntakeServiceError ? err.code : "readiness_check_failed";
        return {
          ok: false,
          toModel: { ok: false, reason: code },
          effects: [],
        };
      }
    }

    default:
      return {
        ok: false,
        toModel: { ok: false, reason: "unknown_tool" },
        effects: [],
      };
  }
}

// ---------------------------------------------------------------------------
// Private Deterministic Verification Gate for `mira.intake` (§5.1, §5.3.1, §5.4)
// ---------------------------------------------------------------------------

const VIETNAMESE_DIACRITIC_RE =
  /[ăâđêôơưáàảãạắằẳẵặấầẩẫậéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/iu;

const INTAKE_TOOL_LEAK_RE =
  /\b(?:get_intake_checklist|patch_intake_fields|request_form_card|check_submit_readiness|saveDraftPatch|tour_job_submit|mirasa\.intake-projection)\b|<\/?tool_call>|```(?:json|tool)|\{\s*"(?:toModel|effects|card_kind|draft_id)"\s*:/i;

const INTAKE_FORBIDDEN_CLAIM_PATTERNS: readonly { code: string; re: RegExp }[] =
  [
    {
      code: "false_auto_submit_claim",
      re: /(?<![\p{L}\d])(?:mira\s+đã\s+(?:tự\s+động\s+)?gửi\s+(?:hồ\s+sơ|yêu\s+cầu|tin\s+đăng)|đã\s+tự\s+động\s+(?:gửi|nộp|xuất\s+bản)|i\s+have\s+(?:automatically\s+)?submitted|automatically\s+submitted\s+your|already\s+submitted\s+your\s+(?:listing|draft|tour))(?![\p{L}\d])/iu,
    },
    {
      code: "guarantee_or_promise",
      re: /(?<![\p{L}\d])(?:cam\s+kết|đảm\s+bảo|bảo\s+đảm|guarantee[ds]?|promise[ds]?|warrant(?:y|ed)?)(?![\p{L}\d])/iu,
    },
    {
      code: "legal_or_tax_advice",
      re: /(?<![\p{L}\d])(?:tư\s+vấn\s+pháp\s+lý|khấu\s+trừ\s+thuế|miễn\s+thuế\s+hợp\s+pháp|legal\s+advice|tax\s+advice|tax\s+deductible)(?![\p{L}\d])/iu,
    },
    {
      code: "markdown_link",
      re: /\[[^\]]+\]\([^)]+\)/u,
    },
  ];

export interface IntakeGateVerdict {
  readonly ok: boolean;
  readonly reasons: readonly string[];
  readonly repairHint: string | null;
}

export function verifyIntakeDraft(
  draft: string,
  ctx: {
    readonly locale: Locale;
    readonly stage: "stage_a" | "stage_b";
    readonly sensitiveUnitStrings: readonly string[];
  },
): IntakeGateVerdict {
  const reasons: string[] = [];
  const trimmed = draft.trim();

  if (!trimmed) {
    return {
      ok: false,
      reasons: ["empty_draft"],
      repairHint:
        "Write a concise, helpful Vietnamese intake reply without any unit numbers, PII, or tool names.",
    };
  }

  if (trimmed.length > MAX_DRAFT_LENGTH) {
    reasons.push("draft_too_long");
  }

  if (containsUnsafeHtml(trimmed)) {
    reasons.push("unsafe_html");
  }

  if (INTAKE_TOOL_LEAK_RE.test(trimmed)) {
    reasons.push("tool_or_prompt_leak");
  }

  for (const rule of INTAKE_FORBIDDEN_CLAIM_PATTERNS) {
    if (rule.re.test(trimmed)) {
      reasons.push(`forbidden_claim:${rule.code}`);
    }
  }

  const sensitiveLeaks = detectIntakeSensitiveLeak(
    trimmed,
    ctx.sensitiveUnitStrings,
  );
  for (const leak of sensitiveLeaks) {
    reasons.push(`pii_or_unit_leak:${leak}`);
  }

  if (ctx.stage === "stage_a" && ctx.locale === "vi") {
    const letters = trimmed.replace(/[^A-Za-z]/g, "");
    const hasViDiacritics = VIETNAMESE_DIACRITIC_RE.test(trimmed);
    const folded = foldVietnamese(trimmed);
    const looksViAscii =
      /\b(?:can ho|toa nha|vi tri|hinh anh|mat bang|xac nhan|gui yeu cau|thong tin)\b/.test(
        folded,
      );
    if (letters.length >= 25 && !hasViDiacritics && !looksViAscii) {
      reasons.push("stage_a_not_vietnamese");
    }
  } else if (ctx.stage === "stage_b" && ctx.locale === "en") {
    const viMatches = trimmed.match(
      new RegExp(VIETNAMESE_DIACRITIC_RE.source, "giu"),
    );
    if (viMatches && viMatches.length >= 2) {
      reasons.push("vietnamese_leak_in_english");
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    ok: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    repairHint:
      uniqueReasons.length > 0
        ? [
            `Fix intake gate violations: ${uniqueReasons.join(", ")}.`,
            "Write a concise Vietnamese guidance reply.",
            "NEVER include exact unit numbers, tower-unit codes, phone numbers, emails, URLs, internal tool names, guarantees, or claims of automatic submission.",
          ].join(" ")
        : null,
  };
}

// ---------------------------------------------------------------------------
// Scoped Intake Turn Store (Reuses Migration 006 `conversations` & `conversation_turns`
// + B1 Shared `chat_message` Entitlement Ledger)
// ---------------------------------------------------------------------------

export interface IntakeTurnRecord {
  readonly expired?: boolean;
  readonly id: string;
  readonly conversationId: string;
  readonly accountId: string;
  readonly draftId: string | null;
  readonly idempotencyKey: string;
  readonly inputHmacHex: string;
  readonly tier: TurnTier;
  readonly status: TurnStatus;
  readonly gateOutcome: TurnGateOutcome | null;
  readonly locale: Locale;
  readonly charged: boolean;
  readonly userTextRedacted: string | null;
  readonly canonicalText: string | null;
  readonly assistantText: string | null;
  readonly partsJson: readonly ChatMessagePart[] | null;
  readonly effectsJson: readonly IntakeHostEffect[] | null;
  readonly entitlementHoldId: string | null;
  readonly usageEventId: string | null;
  readonly costMicroUsd: number | null;
  readonly failureReason: string | null;
  readonly createdAt: string;
  readonly committedAt: string | null;
}

export type AdmitIntakeTurnResult =
  | {
      readonly kind: "admitted";
      readonly turn: IntakeTurnRecord;
      readonly holdId: string;
      readonly messagesRemaining: number;
    }
  | {
      readonly kind: "existing";
      readonly turn: IntakeTurnRecord;
    }
  | {
      readonly kind: "quota_exhausted";
      readonly available: number;
    }
  | {
      readonly kind: "account_ineligible";
    }
  | {
      readonly kind: "consent_required";
    };

export type CommitIntakeTurnResult =
  | {
      readonly kind: "committed";
      readonly turn: IntakeTurnRecord;
    }
  | {
      readonly kind: "aborted_conflict";
      readonly reason:
        | "consent_withdrawn"
        | "hold_expired"
        | "draft_unavailable"
        | "turn_not_admitted";
    };

export interface IntakeTurnStore {
  getOrCreateIntakeConversation(input: {
    initialId?: string;
    readonly conversationId?: string;
    readonly accountId: string;
    readonly draftId: string;
    readonly locale: Locale;
  }): Promise<
    | { ok: true; conversation: ConversationRecord }
    | { ok: false; reason: "forbidden" | "not_found" }
  >;

  checkAccountConsent(accountId: string): Promise<ConsentCheckResult>;

  findTurnByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<IntakeTurnRecord | null>;

  getRecentVerifiedHistory(
    conversationId: string,
    limit: number,
  ): Promise<HistoryTurnPair[]>;

  admitTurnAtomic(input: {
    readonly turnId: string;
    readonly conversationId: string;
    readonly accountId: string;
    readonly draftId: string;
    readonly idempotencyKey: string;
    readonly inputHmacBuffer: Buffer;
    readonly locale: Locale;
    readonly userTextRedacted: string;
    readonly holdTtlSeconds?: number;
  }): Promise<AdmitIntakeTurnResult>;

  commitTurnAtomic(input: {
    readonly turnId: string;
    readonly accountId: string;
    readonly draftId: string;
    readonly holdId: string;
    readonly expectedConsentSeq: number;
    readonly gateOutcome: TurnGateOutcome;
    readonly canonicalText: string;
    readonly assistantText: string;
    readonly parts: readonly ChatMessagePart[];
    readonly effects: readonly IntakeHostEffect[];
    readonly usageEventId: string | null;
    readonly costMicroUsd: number | null;
  }): Promise<CommitIntakeTurnResult>;

  failOrFallbackTurnAtomic(input: {
    readonly turnId: string;
    readonly accountId: string;
    readonly holdId: string;
    readonly targetStatus: "failed" | "fallback";
    readonly assistantText: string | null;
    readonly parts: readonly ChatMessagePart[] | null;
    readonly effects: readonly IntakeHostEffect[] | null;
    readonly failureReason: string;
    readonly usageEventId: string | null;
    readonly costMicroUsd: number | null;
  }): Promise<IntakeTurnRecord | null>;

  getTourCreditBalance(accountId: string): Promise<number>;

  findAccountByAuthUserId?(
    authUserId: string,
  ): Promise<{ id: string; status: "pending" | "verified" | "suspended" } | null>;
}

interface IntakeTurnDbRow {
  expired?: boolean;
  id: string;
  conversation_id: string;
  account_id: string;
  conv_draft_id?: string | null;
  idempotency_key: string;
  input_hmac: Buffer;
  tier: TurnTier;
  status: TurnStatus;
  gate_outcome: TurnGateOutcome | null;
  locale: Locale;
  charged: boolean;
  user_text_redacted: string | null;
  canonical_text: string | null;
  assistant_text: string | null;
  parts_json: ChatMessagePart[] | null;
  effects_json: IntakeHostEffect[] | null;
  entitlement_hold_id: string | null;
  usage_event_id: string | null;
  cost_microusd: string | number | null;
  failure_reason: string | null;
  created_at: Date | string;
  committed_at: Date | string | null;
}

function toIso(val: Date | string | null): string | null {
  if (!val) return null;
  return val instanceof Date ? val.toISOString() : String(val);
}

function mapIntakeTurnRow(
  row: IntakeTurnDbRow,
  fallbackDraftId: string | null = null,
): IntakeTurnRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    accountId: row.account_id,
    draftId: row.conv_draft_id ?? fallbackDraftId,
    idempotencyKey: row.idempotency_key,
    expired: row.expired,
    inputHmacHex: Buffer.isBuffer(row.input_hmac)
      ? row.input_hmac.toString("hex")
      : String(row.input_hmac),
    tier: row.tier,
    status: row.status,
    gateOutcome: row.gate_outcome,
    locale: row.locale,
    charged: Boolean(row.charged),
    userTextRedacted: row.user_text_redacted,
    canonicalText: row.canonical_text,
    assistantText: row.assistant_text,
    partsJson: row.parts_json,
    effectsJson: row.effects_json,
    entitlementHoldId: row.entitlement_hold_id,
    usageEventId: row.usage_event_id,
    costMicroUsd:
      row.cost_microusd === null || row.cost_microusd === undefined
        ? null
        : Number(row.cost_microusd),
    failureReason: row.failure_reason,
    createdAt: toIso(row.created_at) ?? new Date().toISOString(),
    committedAt: toIso(row.committed_at),
  };
}

async function checkConsentWithClient(
  client: Pool | PoolClient,
  accountId: string,
): Promise<ConsentCheckResult> {
  const res = await client.query<{
    purpose: string;
    action: "grant" | "withdraw";
    seq: string | number;
  }>(
    `SELECT DISTINCT ON (purpose) purpose, action, seq
       FROM public.consent_receipts
      WHERE app_id = $1
        AND account_id = $2::uuid
        AND purpose IN ($3, $4)
      ORDER BY purpose, seq DESC`,
    [MIRA_APP_ID, accountId, CORE_CONSENT_PURPOSE, MIRA_CHAT_CONSENT_PURPOSE],
  );

  if (res.rows.length === 0) {
    return { active: false, latestSeq: 0, reason: "missing_consent" };
  }

  let maxSeq = 0;
  let hasGrant = false;
  for (const row of res.rows) {
    const seqNum = Number(row.seq);
    if (seqNum > maxSeq) maxSeq = seqNum;
    if (row.action === "withdraw") {
      return { active: false, latestSeq: maxSeq, reason: "withdrawn" };
    }
    if (row.action === "grant") {
      hasGrant = true;
    }
  }

  return hasGrant
    ? { active: true, latestSeq: maxSeq }
    : { active: false, latestSeq: maxSeq, reason: "missing_consent" };
}

/**
 * PostgreSQL `IntakeTurnStore` backed by the least-privilege `mirasa_app` role.
 * Reuses migration 006 `public.conversations` (`surface = 'intake'`, `skill = 'mira.intake'`),
 * `public.conversation_turns`, and B1's shared `chat_message` entitlement ledger.
 */
export function createPgIntakeTurnStore(explicitPool?: Pool): IntakeTurnStore {
  const resolvePool = (): Pool => {
    const p = explicitPool ?? getPool("app");
    if (!p) {
      throw new Error(
        "createPgIntakeTurnStore: app database pool is not configured.",
      );
    }
    return p;
  };

  return {
    async getOrCreateIntakeConversation(input) {
      const pool = resolvePool();
      if (input.conversationId) {
        const res = await pool.query<{
          id: string;
          account_id: string;
          listing_id: string | null;
          draft_id: string | null;
          surface: "listing_public" | "intake";
          skill: "mira.listing" | "mira.intake";
          locale: Locale;
          created_at: Date | string;
          updated_at: Date | string;
          last_turn_at: Date | string | null;
        }>(
          `SELECT id, account_id, listing_id, draft_id, surface, skill, locale,
                  created_at, updated_at, last_turn_at
             FROM public.conversations
            WHERE id = $1::uuid
            LIMIT 1`,
          [input.conversationId],
        );
        const row = res.rows[0];
        if (!row) {
          return { ok: false, reason: "not_found" };
        }
        // Strict ownership + single-draft + intake-surface scope check (I5, §3.6)
        if (
          row.account_id !== input.accountId ||
          row.draft_id !== input.draftId ||
          row.surface !== "intake" ||
          row.skill !== INTAKE_SKILL_ID
        ) {
          return { ok: false, reason: "forbidden" };
        }
        return {
          ok: true,
          conversation: {
            id: row.id,
            accountId: row.account_id,
            listingId: row.listing_id,
            draftId: row.draft_id,
            surface: row.surface,
            skill: row.skill,
            locale: row.locale,
            createdAt: toIso(row.created_at) ?? new Date().toISOString(),
            updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
            lastTurnAt: toIso(row.last_turn_at),
          },
        };
      }

      const ins = await pool.query<{
        id: string;
        account_id: string;
        listing_id: string | null;
        draft_id: string | null;
        surface: "listing_public" | "intake";
        skill: "mira.listing" | "mira.intake";
        locale: Locale;
        created_at: Date | string;
        updated_at: Date | string;
        last_turn_at: Date | string | null;
      }>(
        `INSERT INTO public.conversations (id, account_id, listing_id, draft_id, surface, skill, locale)
         VALUES (coalesce($4::uuid, gen_random_uuid()), $1::uuid, NULL, $2::uuid, 'intake', 'mira.intake', $3)
         ON CONFLICT (id) DO UPDATE SET id = excluded.id
         RETURNING id, account_id, listing_id, draft_id, surface, skill, locale,
                   created_at, updated_at, last_turn_at`,
        [input.accountId, input.draftId, input.locale, input.initialId],
      );
      const row = ins.rows[0];
      return {
        ok: true,
        conversation: {
          id: row.id,
          accountId: row.account_id,
          listingId: row.listing_id,
          draftId: row.draft_id,
          surface: row.surface,
          skill: row.skill,
          locale: row.locale,
          createdAt: toIso(row.created_at) ?? new Date().toISOString(),
          updatedAt: toIso(row.updated_at) ?? new Date().toISOString(),
          lastTurnAt: toIso(row.last_turn_at),
        },
      };
    },

    async checkAccountConsent(accountId) {
      return checkConsentWithClient(resolvePool(), accountId);
    },

    async findTurnByIdempotencyKey(idempotencyKey) {
      const pool = resolvePool();
      const res = await pool.query<IntakeTurnDbRow>(
        `SELECT t.*, c.draft_id AS conv_draft_id
           FROM public.chat_turn_history_v AS t
           JOIN public.conversations AS c ON c.id = t.conversation_id
          WHERE t.idempotency_key = $1
          LIMIT 1`,
        [idempotencyKey],
      );
      return res.rows[0] ? mapIntakeTurnRow(res.rows[0]) : null;
    },

    async getRecentVerifiedHistory(conversationId, limit) {
      const pool = resolvePool();
      const safeLimit = Math.max(0, Math.min(limit, MAX_HISTORY_TURNS));
      if (safeLimit === 0) return [];

      const res = await pool.query<{
        user_text_redacted: string | null;
        canonical_text: string | null;
      }>(
        `SELECT user_text_redacted, canonical_text
           FROM public.chat_turn_history_v
          WHERE conversation_id = $1::uuid
            AND status = 'committed'
            AND user_text_redacted IS NOT NULL
            AND canonical_text IS NOT NULL
          ORDER BY created_at DESC
          LIMIT $2`,
        [conversationId, safeLimit],
      );
      return res.rows.reverse().map((r) => ({
        userTextRedacted: r.user_text_redacted!,
        canonicalText: r.canonical_text!,
      }));
    },

    async admitTurnAtomic(input) {
      const pool = resolvePool();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        const accRes = await client.query<{ status: string }>(
          `SELECT status FROM public.accounts WHERE id = $1::uuid LIMIT 1`,
          [input.accountId],
        );
        if (!accRes.rows[0] || accRes.rows[0].status !== "verified") {
          await client.query("ROLLBACK");
          return { kind: "account_ineligible" };
        }

        const consent = await checkConsentWithClient(client, input.accountId);
        if (!consent.active) {
          await client.query("ROLLBACK");
          return { kind: "consent_required" };
        }

        // Serialize duplicate requests before checking replay and reserving a hold.
        await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))", [input.idempotencyKey]);
        const existingRes = await client.query<IntakeTurnDbRow>(
          `SELECT t.*, c.draft_id AS conv_draft_id
             FROM public.chat_turn_history_v AS t
             JOIN public.conversations AS c ON c.id = t.conversation_id
            WHERE t.idempotency_key = $1
            LIMIT 1`,
          [input.idempotencyKey],
        );
        if (existingRes.rows[0]) {
          await client.query("ROLLBACK");
          return {
            kind: "existing",
            turn: mapIntakeTurnRow(existingRes.rows[0]),
          };
        }

        // Lock order #1: B1 SECURITY DEFINER reserves 1 shared `chat_message` (locks accounts first)
        const reserveRes = await reserveEntitlement(
          {
            accountId: input.accountId,
            kind: "chat_message",
            scopeKey: chatTurnScope(input.turnId),
            ttlSeconds: input.holdTtlSeconds ?? 120,
          },
          { db: client },
        );

        if (reserveRes.kind === "refused") {
          await client.query("ROLLBACK");
          if (reserveRes.reason === "account_ineligible") {
            return { kind: "account_ineligible" };
          }
          return {
            kind: "quota_exhausted",
            available: reserveRes.available ?? 0,
          };
        }

        const holdId = reserveRes.hold.holdId;
        const messagesRemaining = reserveRes.availableAfter;

        const insertRes = await client.query<IntakeTurnDbRow>(
          `INSERT INTO public.conversation_turns (
             id, conversation_id, account_id, listing_id, idempotency_key,
             input_hmac, tier, status, locale, dossier_version,
             user_text_redacted, entitlement_hold_id
           )
           VALUES (
             $1::uuid, $2::uuid, $3::uuid, NULL, $4,
             $5, 'lc2', 'admitted', $6, NULL,
             $7, $8::uuid
           )
           RETURNING *`,
          [
            input.turnId,
            input.conversationId,
            input.accountId,
            input.idempotencyKey,
            input.inputHmacBuffer,
            input.locale,
            input.userTextRedacted,
            holdId,
          ],
        );

        await client.query("COMMIT");
        return {
          kind: "admitted",
          turn: mapIntakeTurnRow(insertRes.rows[0], input.draftId),
          holdId,
          messagesRemaining,
        };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        const pgCode =
          err && typeof err === "object" && "code" in err
            ? String((err as { code?: unknown }).code)
            : "";
        if (pgCode === "23505") {
          const existing = await this.findTurnByIdempotencyKey(
            input.idempotencyKey,
          );
          if (existing) {
            return { kind: "existing", turn: existing };
          }
        }
        throw err;
      } finally {
        client.release();
      }
    },

    async commitTurnAtomic(input) {
      const pool = resolvePool();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        // Lock order #1: settle hold via B1 SECURITY DEFINER (locks accounts first)
        const settleRes = await settleEntitlement(
          { accountId: input.accountId, holdId: input.holdId },
          { db: client },
        );
        if (settleRes.kind === "refused") {
          await client.query("ROLLBACK");
          return { kind: "aborted_conflict", reason: "hold_expired" };
        }

        // Recheck active consent and checkpoint sequence
        const consent = await checkConsentWithClient(client, input.accountId);
        if (!consent.active || consent.latestSeq !== input.expectedConsentSeq) {
          await client.query("ROLLBACK");
          return { kind: "aborted_conflict", reason: "consent_withdrawn" };
        }

        // Recheck draft ownership
        const draftRes = await client.query<{ account_id: string }>(
          `SELECT account_id FROM public.listing_drafts WHERE id = $1::uuid LIMIT 1`,
          [input.draftId],
        );
        if (
          !draftRes.rows[0] ||
          draftRes.rows[0].account_id !== input.accountId
        ) {
          await client.query("ROLLBACK");
          return { kind: "aborted_conflict", reason: "draft_unavailable" };
        }

        const turnCheck = await client.query<{ status: string }>(
          `SELECT status FROM public.conversation_turns WHERE id = $1::uuid FOR UPDATE`,
          [input.turnId],
        );
        if (!turnCheck.rows[0] || turnCheck.rows[0].status !== "admitted") {
          await client.query("ROLLBACK");
          return { kind: "aborted_conflict", reason: "turn_not_admitted" };
        }

        const updated = await client.query<IntakeTurnDbRow>(
          `UPDATE public.conversation_turns
              SET status = 'committed',
                  gate_outcome = $2,
                  charged = true,
                  canonical_text = $3,
                  assistant_text = $4,
                  parts_json = $5::jsonb,
                  effects_json = $6::jsonb,
                  usage_event_id = $7::uuid,
                  cost_microusd = $8::bigint,
                  committed_at = now()
            WHERE id = $1::uuid
              AND status = 'admitted'
            RETURNING *`,
          [
            input.turnId,
            input.gateOutcome,
            input.canonicalText,
            input.assistantText,
            JSON.stringify(input.parts),
            JSON.stringify(input.effects),
            input.usageEventId,
            input.costMicroUsd,
          ],
        );

        await client.query(
          `UPDATE public.conversations
              SET updated_at = now(),
                  last_turn_at = now()
            WHERE id = $1::uuid`,
          [updated.rows[0].conversation_id],
        );

        await client.query("COMMIT");
        return {
          kind: "committed",
          turn: mapIntakeTurnRow(updated.rows[0], input.draftId),
        };
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async failOrFallbackTurnAtomic(input) {
      const pool = resolvePool();
      const client = await pool.connect();
      try {
        await client.query("BEGIN");

        await releaseEntitlement(
          {
            accountId: input.accountId,
            holdId: input.holdId,
            reason:
              input.failureReason.replace(/[^a-z0-9_]/gi, "_").slice(0, 64) ||
              "turn_failed",
          },
          { db: client },
        );

        const updated = await client.query<IntakeTurnDbRow>(
          `UPDATE public.conversation_turns
              SET status = $2,
                  gate_outcome = CASE WHEN $2 = 'fallback' THEN 'fallback' ELSE gate_outcome END,
                  charged = false,
                  assistant_text = $3,
                  parts_json = $4::jsonb,
                  effects_json = $5::jsonb,
                  failure_reason = $6,
                  usage_event_id = $7::uuid,
                  cost_microusd = $8::bigint,
                  committed_at = now()
            WHERE id = $1::uuid
              AND status = 'admitted'
            RETURNING *`,
          [
            input.turnId,
            input.targetStatus,
            input.assistantText,
            input.parts ? JSON.stringify(input.parts) : null,
            input.effects ? JSON.stringify(input.effects) : null,
            input.failureReason,
            input.usageEventId,
            input.costMicroUsd,
          ],
        );

        await client.query("COMMIT");
        return updated.rows[0] ? mapIntakeTurnRow(updated.rows[0]) : null;
      } catch (err) {
        await client.query("ROLLBACK").catch(() => undefined);
        throw err;
      } finally {
        client.release();
      }
    },

    async getTourCreditBalance(accountId) {
      const balances = await getAccountBalances(accountId, {
        db: resolvePool(),
      });
      return balances.tour_credit.available;
    },

    async findAccountByAuthUserId(authUserId) {
      const pool = resolvePool();
      const res = await pool.query<{
        id: string;
        status: "pending" | "verified" | "suspended";
      }>(
        `SELECT id, status FROM public.accounts WHERE auth_user_id = $1 LIMIT 1`,
        [authUserId],
      );
      return res.rows[0] ?? null;
    },
  };
}

// ---------------------------------------------------------------------------
// Completion-Only LC2 Intake Executor (`executeIntakeTurn`, §5.1–5.2, §5.4, C3)
// ---------------------------------------------------------------------------

export interface ExecuteIntakeTurnInput {
  readonly accountId: string;
  readonly draftId: string;
  readonly conversationId?: string;
  readonly clientTurnId: string;
  readonly retryOf?: string;
  readonly text: string;
  readonly locale?: Locale;
  readonly channel?: TurnChannel;
  readonly signal?: AbortSignal;
  readonly extraSensitiveUnits?: readonly string[];
}

export interface ExecuteIntakeTurnDeps {
  readonly turnStore?: IntakeTurnStore;
  readonly intakeStore?: IntakeStore;
  readonly budget?: BudgetPort;
  readonly transport?: Lc2ModelTransport;
  readonly requestHmacSecret?: string;
  readonly stageBudgets?: Partial<TurnDeadlineBudgets>;
  readonly writerModel?: string;
  readonly repairModel?: string;
  readonly localizerModel?: string;
  readonly onModelRequest?: (req: OpenRouterChatRequest) => void;
  readonly onBeforeCommit?: () => Promise<void>;
}

export type ExecuteIntakeTurnResult =
  | {
      readonly kind: "completed" | "replay";
      readonly turnId: string;
      readonly conversationId: string;
      readonly draftId: string;
      readonly status: "committed" | "fallback";
      readonly gateOutcome: TurnGateOutcome;
      readonly tier: TurnTier;
      readonly locale: Locale;
      readonly text: string;
      readonly canonicalText: string;
      readonly parts: readonly ChatMessagePart[];
      readonly effects: readonly IntakeHostEffect[];
      readonly charged: boolean;
      readonly replayed: boolean;
      readonly resting?: boolean;
      readonly messagesRemaining?: number;
    }
  | {
      readonly kind: "refused";
      readonly code:
        | "unauthenticated"
        | "account_ineligible"
        | "consent_required"
        | "draft_not_found"
        | "forbidden"
        | "conversation_forbidden"
        | "input_fingerprint_mismatch"
        | "turn_in_progress"
        | "turn_expired"
        | "quota_exhausted"
        | "aborted";
      readonly status: 401 | 403 | 404 | 409 | 429 | 499;
      readonly message: string;
      readonly charged: false;
    };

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

function buildIntakeMessageParts(
  text: string,
  effects: readonly IntakeHostEffect[],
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

function deduplicateIntakeEffects(
  effects: readonly IntakeHostEffect[],
): IntakeHostEffect[] {
  const seen = new Set<string>();
  const out: IntakeHostEffect[] = [];
  for (const eff of effects) {
    const key = `${eff.type}:${eff.card_kind}:${eff.draft_id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(eff);
  }
  return out;
}

function buildIntakeOpenRouterRequest(params: {
  readonly model: string;
  readonly messages: readonly Record<string, unknown>[];
  readonly includeTools: boolean;
  readonly maxTokens: number;
  readonly effort?: "low" | "medium" | "high";
}): OpenRouterChatRequest {
  return buildOpenRouterChatRequest({
    model: params.model,
    messages: params.messages,
    ...(params.includeTools ? { tools: INTAKE_TOOL_SCHEMAS } : {}),
    ...(params.effort ? { reasoning: { effort: params.effort } } : {}),
    temperature: 0.1,
    maxTokens: params.maxTokens,
    zeroRetention: true,
    allowFallbacks: false,
    includeUsage: true,
  });
}

function buildIntakeProjectionSystemMessage(detail: DraftDetailView): string {
  const projection = buildRedactedChecklistSummary(detail);
  return `Current redacted intake draft checklist projection (presence flags and counts only — exact unit is never shown):\n${JSON.stringify(projection)}`;
}

/**
 * Completion-only LC2 Verified Turn Executor for `mira.intake` (§5.1–5.2, §5.4, §8.4 Slice C3).
 *
 * - Runs on `@anka-ventures/expert-runtime` (`OrdinaryPrivateScope`, <= 1 bounded repair, completion-only).
 * - Shares the B1 10-message ledger (`chat_message`) and B4 daily budget (`global` + `account:<id>`).
 * - Strictly redacts exact unit numbers and PII from user input, draft context, tool I/O, and history
 *   BEFORE any model call, and enforces a fail-closed egress assertion on every request.
 * - Never auto-submits the draft or mutates exact `unit` through the model.
 */
export async function executeIntakeTurn(
  input: ExecuteIntakeTurnInput,
  deps: ExecuteIntakeTurnDeps = {},
): Promise<ExecuteIntakeTurnResult> {
  const startedAt = Date.now();
  const locale: Locale = input.locale ?? "vi";
  const channel: TurnChannel = input.channel ?? "web";
  const turnStore = deps.turnStore ?? createPgIntakeTurnStore();
  const intakeStore = deps.intakeStore ?? createPgIntakeStore();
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
    // 1. Authorize account + load owned draft via C2 `getDraftDetail`
    let draftDetail: DraftDetailView;
    try {
      draftDetail = await getDraftDetail(
        { accountId: input.accountId, draftId: input.draftId },
        { store: intakeStore },
      );
    } catch (err) {
      if (err instanceof IntakeServiceError) {
        if (err.status === 401) {
          return {
            kind: "refused",
            code: "unauthenticated",
            status: 401,
            message: err.message,
            charged: false,
          };
        }
        if (err.code === "account_not_verified") {
          return {
            kind: "refused",
            code: "account_ineligible",
            status: 403,
            message: err.message,
            charged: false,
          };
        }
        if (err.status === 404) {
          return {
            kind: "refused",
            code: "draft_not_found",
            status: 404,
            message: err.message,
            charged: false,
          };
        }
        return {
          kind: "refused",
          code: "forbidden",
          status: 403,
          message: err.message,
          charged: false,
        };
      }
      throw err;
    }

    // 2. Check active consent BEFORE replay or admission (§5.1)
    const initialConsent = await turnStore.checkAccountConsent(input.accountId);
    if (!initialConsent.active) {
      return {
        kind: "refused",
        code: "consent_required",
        status: 403,
        message: "Active chat consent is required.",
        charged: false,
      };
    }

    // 3. Resolve or create intake-scoped conversation (strictly bound to account + draft)
    const convRes = await turnStore.getOrCreateIntakeConversation({
      conversationId: input.conversationId,
      initialId: input.conversationId ? undefined : firstConversationId(
        input.accountId, `intake:${draftDetail.draft.id}`, channel, input.retryOf || input.clientTurnId, deps.requestHmacSecret),
      accountId: input.accountId,
      draftId: draftDetail.draft.id,
      locale,
    });
    if (!convRes.ok) {
      return {
        kind: "refused",
        code: "conversation_forbidden",
        status: 403,
        message: "Conversation does not belong to this account and intake draft.",
        charged: false,
      };
    }
    const conversation = convRes.conversation;

    // 4. Collect sensitive unit variants from draft + redact user text BEFORE storage/HMAC/egress
    const sensitiveUnits = collectSensitiveUnitsFromDraft(
      draftDetail.draft.payload,
      input.extraSensitiveUnits,
    );
    const redactedInput = redactIntakeText(input.text, {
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
      listingId: draftDetail.draft.id,
      locale,
      redactedText: sanitizedUserText,
      secret: deps.requestHmacSecret,
    });
    const inputHmacHex = inputHmacBuffer.toString("hex");

    const handleExistingTurn = (
      existing: IntakeTurnRecord,
    ): ExecuteIntakeTurnResult => {
      if (
        existing.accountId !== input.accountId ||
        existing.conversationId !== conversation.id ||
        existing.draftId !== draftDetail.draft.id ||
        existing.inputHmacHex !== inputHmacHex
      ) {
        return {
          kind: "refused",
          code: "input_fingerprint_mismatch",
          status: 409,
          message:
            "Idempotency key was already used with different input or scope.",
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
          message:
            "A turn with this idempotency key is currently in progress.",
          charged: false,
        };
      }

      const savedText =
        existing.assistantText ?? getCheckedFallback(existing.locale);
      const savedEffects = existing.effectsJson ?? [];
      const savedParts =
        existing.partsJson ?? buildIntakeMessageParts(savedText, savedEffects);

      return {
        kind: "replay",
        turnId: existing.id,
        conversationId: existing.conversationId,
        draftId: draftDetail.draft.id,
        status: existing.status === "committed" ? "committed" : "fallback",
        gateOutcome: existing.gateOutcome ?? "fallback",
        tier: existing.tier,
        locale: existing.locale,
        text: savedText,
        canonicalText: existing.canonicalText ?? "",
        parts: savedParts,
        effects: savedEffects,
        charged: false,
        replayed: true,
        ...(existing.failureReason?.includes("budget")
          ? { resting: true }
          : {}),
      };
    };

    // 5. Idempotency replay check FIRST (zero extra message charge, zero model calls)
    const preExisting =
      await turnStore.findTurnByIdempotencyKey(idempotencyKey);
    if (preExisting) {
      return handleExistingTurn(preExisting);
    }

    // 6. Atomic LC2 admission: verify account + consent + reserve 1 shared chat_message hold
    const turnId = randomUUID();
    const admission = await turnStore.admitTurnAtomic({
      turnId,
      conversationId: conversation.id,
      accountId: input.accountId,
      draftId: draftDetail.draft.id,
      idempotencyKey,
      inputHmacBuffer,
      locale,
      userTextRedacted: sanitizedUserText,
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

    const reconcileAllPendingBudgets = async (): Promise<void> => {
      for (const call of pendingBudgetCalls) {
        if (call.settledOrReleased) continue;
        const conservativeFallback = resolveConservativeUnknownCostMicroUsd({
          modelRoute: call.modelRoute,
          reservedMicroUsd: call.reservedMicroUsd,
        });
        await budget.reconcile({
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
      }
    };

    const assertConsentStillCurrent = async (): Promise<void> => {
      const check = await turnStore.checkAccountConsent(input.accountId);
      if (!check.active || check.latestSeq !== initialConsent.latestSeq) {
        throw new ConsentWithdrawnError();
      }
    };

    // Budget-gated, consent-fenced, leak-scanned physical model dispatch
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

      // Fail-closed egress check BEFORE reserving budget or touching transport!
      assertIntakeModelRequestClean(params.request, sensitiveUnits);

      const reserveMicroUsd = estimateWorstCaseMicroUsd({
        modelRoute: params.model,
        maxInputTokens: params.maxInputTokens,
        maxOutputTokens: params.maxOutputTokens,
        maxReasoningTokens: params.stage === "writer" ? 512 : 0,
      });

      // Intake uses global + account:<accountId> budget scopes (`listingId: null`, §5.1)
      const budgetTake = await budget.take({
        idempotencyKey: `turn:${turnId}:${params.stage}:${params.round}`,
        listingId: null,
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

      deps.onModelRequest?.(params.request);

      callRec.dispatched = true;
      const response = await transport.complete(params.request, {
        stage: params.stage,
        round: params.round,
        signal: params.signal,
      });

      const usage = response.usage;
      const inTok =
        typeof usage?.promptTokens === "number" && usage.promptTokens >= 0
          ? Math.round(usage.promptTokens)
          : null;
      const outTok =
        typeof usage?.completionTokens === "number" &&
        usage.completionTokens >= 0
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

    // 7. Load scoped intake history and re-scrub against current draft unit strings & PII
    const historyPairs = await turnStore.getRecentVerifiedHistory(
      conversation.id,
      MAX_HISTORY_TURNS,
    );
    const historyMessages: Array<Record<string, unknown>> = [];
    for (const pair of historyPairs) {
      historyMessages.push({
        role: "user",
        content: redactIntakeText(pair.userTextRedacted, {
          sensitiveUnitStrings: sensitiveUnits,
        }).text,
      });
      historyMessages.push({
        role: "assistant",
        content: redactIntakeText(pair.canonicalText, {
          sensitiveUnitStrings: sensitiveUnits,
          maxLength: MAX_DRAFT_LENGTH,
        }).text,
      });
    }

    let collectedEffects: IntakeHostEffect[] = [];
    let stageASecondFailure = false;
    let firstDispatchBudgetExhausted = false;
    let failureReason = "gate_failed";

    const writerModel = deps.writerModel ?? resolveWriterModel();
    const repairModel = deps.repairModel ?? resolveRepairModel();
    const localizerModel = deps.localizerModel ?? resolveLocalizerModel();

    // 8. Stage A on `@anka-ventures/expert-runtime` (`mira.intake`, <= 1 repair, completion-only!)
    const skill = defineSkill({
      id: INTAKE_SKILL_ID,
      verify({ text, repairCount }) {
        const verdict = verifyIntakeDraft(text, {
          locale: "vi",
          stage: "stage_a",
          sensitiveUnitStrings: sensitiveUnits,
        });
        if (verdict.ok) {
          return { kind: "retain" };
        }
        failureReason = `gate:${verdict.reasons.join(",")}`;
        if (repairCount === 0) {
          return {
            kind: "repair",
            instruction:
              verdict.repairHint ??
              "Fix all intake policy violations in concise Vietnamese.",
          };
        }
        stageASecondFailure = true;
        return { kind: "retain" };
      },
    });

    const runtime = createExpertRuntime<{ calls: number }>({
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

    let verifiedFinalText = "";
    let canonicalText = "";
    let gateOutcome: TurnGateOutcome = "fallback";
    let commitReady = false;

    try {
      const writerBudget = Math.min(budgets.writerMs, timeRemainingForWork());
      if (writerBudget <= 0) {
        throw new Error("stage_timeout");
      }

      const stageAResult: CompletedText = await withStageTimeout(
        async (stageSignal) => {
          const exec = runtime.run({
            skillId: INTAKE_SKILL_ID,
            scope: runtimeScope,
            signal: stageSignal,
            writer: async ({ signal }) => {
              const messages: Array<Record<string, unknown>> = [
                { role: "system", content: MIRA_INTAKE_SYSTEM_PROMPT_PREFIX },
                {
                  role: "system",
                  content: buildIntakeProjectionSystemMessage(draftDetail),
                },
                ...historyMessages,
                { role: "user", content: sanitizedUserText },
              ];

              const dedupCache = new Map<
                string,
                {
                  toModel: Record<string, unknown>;
                  effects: readonly IntakeHostEffect[];
                }
              >();
              let draftText = "";
              let calls = 0;

              for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
                const req = buildIntakeOpenRouterRequest({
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

                const parsedToolCalls = toolCalls.map((tc) => {
                  let parsedArgs: unknown = {};
                  try {
                    parsedArgs = JSON.parse(tc.argumentsJson || "{}");
                  } catch {
                    parsedArgs = {};
                  }
                  const safeArgsJson = JSON.stringify(
                    redactJsonValueStrings(parsedArgs, sensitiveUnits),
                  );
                  return { tc, parsedArgs, safeArgsJson };
                });

                messages.push({
                  role: "assistant",
                  content: resp.content
                    ? redactIntakeText(resp.content, {
                        sensitiveUnitStrings: sensitiveUnits,
                        maxLength: MAX_DRAFT_LENGTH,
                      }).text
                    : "",
                  tool_calls: parsedToolCalls.map(({ tc, safeArgsJson }) => ({
                    id: tc.id,
                    type: "function",
                    function: {
                      name: tc.name,
                      arguments: safeArgsJson,
                    },
                  })),
                });

                for (const { tc, parsedArgs } of parsedToolCalls) {
                  const dedupKey = `${tc.name}:${JSON.stringify(parsedArgs)}`;
                  let toolOut = dedupCache.get(dedupKey);
                  if (!toolOut) {
                    const executed = await executeIntakeTool(
                      tc.name,
                      parsedArgs,
                      {
                        turnId,
                        accountId: input.accountId,
                        draftId: draftDetail.draft.id,
                        locale,
                        intakeStore,
                        getTourCreditBalance: (accId) =>
                          turnStore.getTourCreditBalance(accId),
                        extraSensitiveUnits: input.extraSensitiveUnits,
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

                  // STRICT FACT/CARD SEPARATION (I4): ONLY `toModel` enters model messages!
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

            // Bounded SINGLE repair pass (§5.1): NEVER echoes rejected draft!
            repair: async ({ instruction, signal }) => {
              const repairBudget = Math.min(
                budgets.repairMs,
                timeRemainingForWork(),
              );
              if (repairBudget <= 0) {
                throw new Error("stage_timeout");
              }

              const repairReq = buildIntakeOpenRouterRequest({
                model: repairModel,
                includeTools: false,
                maxTokens: 500,
                effort: "low",
                messages: [
                  { role: "system", content: MIRA_INTAKE_SYSTEM_PROMPT_PREFIX },
                  {
                    role: "system",
                    content: buildIntakeProjectionSystemMessage(draftDetail),
                  },
                  {
                    role: "user",
                    content: [
                      `User intake message (sanitized): ${sanitizedUserText}`,
                      `Repair instructions: ${instruction}`,
                      "Write a fresh, concise, policy-compliant Vietnamese intake reply.",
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

          // Strictly completion-only: discard internal SDK deltas (I1)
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
        let candidateText = verifiedViDraft;
        let localizationPassed = true;

        // 9. Stage B Localizer when locale === "en" (I3: failure -> checked English fallback!)
        if (locale === "en") {
          const locBudget = Math.min(
            budgets.localizerMs,
            timeRemainingForWork(),
          );
          if (locBudget <= 0) {
            throw new Error("stage_timeout");
          }

          const locReq = buildIntakeOpenRouterRequest({
            model: localizerModel,
            includeTools: false,
            maxTokens: 500,
            effort: "low",
            messages: [
              {
                role: "system",
                content:
                  "Translate the verified Vietnamese listing-intake assistant reply into clear, natural English. Never include exact unit numbers, tower-unit codes, PII, internal tool names, guarantees, or claims of automatic submission, and leave zero Vietnamese prose.",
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

          const locVerdict = verifyIntakeDraft(locResp.content.trim(), {
            locale: "en",
            stage: "stage_b",
            sensitiveUnitStrings: sensitiveUnits,
          });
          if (!locVerdict.ok) {
            localizationPassed = false;
            failureReason = `localization_failed:${locVerdict.reasons.join(",")}`;
          } else {
            candidateText = locResp.content.trim();
          }
        }

        if (localizationPassed) {
          canonicalText = verifiedViDraft;
          verifiedFinalText = candidateText;
          gateOutcome = stageAResult.repairCount === 1 ? "repaired" : "passed";
          commitReady = true;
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
        await turnStore.failOrFallbackTurnAtomic({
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
        await turnStore.failOrFallbackTurnAtomic({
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

    if (commitReady && deps.onBeforeCommit) {
      await deps.onBeforeCommit();
    }

    if (input.signal?.aborted) {
      await finishFailedBudget("caller_aborted");
      await turnStore.failOrFallbackTurnAtomic({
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

    // 10A. Budget exhausted before any dispatch -> resting notice, release hold, ZERO charge, ZERO model calls!
    if (firstDispatchBudgetExhausted) {
      const restingText = getBudgetRestingNotice(locale);
      const restingParts = buildIntakeMessageParts(restingText, []);
      await finishFailedBudget(failureReason);
      await turnStore.failOrFallbackTurnAtomic({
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
        draftId: draftDetail.draft.id,
        status: "fallback",
        gateOutcome: "fallback",
        tier: "lc2",
        locale,
        text: restingText,
        canonicalText: "",
        parts: restingParts,
        effects: [],
        charged: false,
        replayed: false,
        resting: true,
      };
    }

    // 10B. Verified commit path: atomically settle 1 shared chat_message + commit turn + reconcile budget!
    if (commitReady && verifiedFinalText) {
      const finalEffects = deduplicateIntakeEffects(collectedEffects);
      const finalParts = buildIntakeMessageParts(
        verifiedFinalText,
        finalEffects,
      );

      const commitRes = await turnStore.commitTurnAtomic({
        turnId,
        accountId: input.accountId,
        draftId: draftDetail.draft.id,
        holdId,
        expectedConsentSeq: initialConsent.latestSeq,
        gateOutcome,
        canonicalText,
        assistantText: verifiedFinalText,
        parts: finalParts,
        effects: finalEffects,
        usageEventId:
          pendingBudgetCalls[pendingBudgetCalls.length - 1]?.usageId ?? null,
        costMicroUsd: null,
      });

      if (commitRes.kind === "committed") {
        await reconcileAllPendingBudgets();
        return {
          kind: "completed",
          turnId,
          conversationId: conversation.id,
          draftId: draftDetail.draft.id,
          status: "committed",
          gateOutcome,
          tier: "lc2",
          locale,
          text: verifiedFinalText,
          canonicalText,
          parts: finalParts,
          effects: finalEffects,
          charged: true,
          replayed: false,
          messagesRemaining: admission.messagesRemaining,
        };
      }

      if (commitRes.reason === "consent_withdrawn") {
        await finishFailedBudget("consent_withdrawn");
        await turnStore.failOrFallbackTurnAtomic({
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

    // 10C. Fallback path: discard unverified effects, release message hold & LLM budget cleanly, zero charge!
    collectedEffects = [];
    const fallbackText = getCheckedFallback(locale);
    const fallbackParts = buildIntakeMessageParts(fallbackText, []);
    await finishFailedBudget(failureReason);
    await turnStore.failOrFallbackTurnAtomic({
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
      draftId: draftDetail.draft.id,
      status: "fallback",
      gateOutcome: "fallback",
      tier: "lc2",
      locale,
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
