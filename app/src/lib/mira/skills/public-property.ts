import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { getFieldDefinition, getLocaleCopy } from "@/lib/mira/contracts";
import type { ListingDossierV1, Locale } from "@/lib/mira/types";
import type { QuestionStore } from "@/lib/questions/service";
import {
  collectSensitiveUnitStrings,
  redactForModelAndStorage,
} from "@/lib/turn/redact";
import {
  formatDossierFactDisplay,
  resolveFactCaveats,
} from "@/lib/turn/renderer";
import type { HostEffect } from "@/lib/turn/types";

export const PUBLIC_PROPERTY_SKILL_ID = "mira.listing" as const;

export const PUBLIC_PROPERTY_TOOL_NAMES = [
  "get_listing_facts",
  "list_tour_views",
  "suggest_room_jump",
  "suggest_photo",
  "record_unanswered_question",
  "offer_lead_capture",
] as const;

export type PublicPropertyToolName = (typeof PUBLIC_PROPERTY_TOOL_NAMES)[number];

const FIELD_KEY_SCHEMA = z
  .string()
  .trim()
  .regex(/^[a-z][a-z0-9_]{1,63}$/, "Invalid field key");

export const getListingFactsInputSchema = z
  .object({
    field_keys: z.array(FIELD_KEY_SCHEMA).min(1).max(8),
    calc_keys: z
      .array(z.enum(["move_in_total", "monthly_total"]))
      .max(2)
      .optional(),
  })
  .strict();

export const listTourViewsInputSchema = z.object({}).strict();

export const suggestRoomJumpInputSchema = z
  .object({
    view_id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{0,63}$/i, "Invalid view_id"),
  })
  .strict();

export const suggestPhotoInputSchema = z
  .object({
    photo_id: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9_-]{0,127}$/i, "Invalid photo_id"),
  })
  .strict();

export const recordUnansweredQuestionInputSchema = z
  .object({
    question_summary: z.string().trim().min(1).max(500),
    field_keys: z.array(FIELD_KEY_SCHEMA).max(5).optional(),
  })
  .strict();

export const offerLeadCaptureInputSchema = z
  .object({
    reason: z.enum(["viewing", "question", "offer"]),
  })
  .strict();

/**
 * OpenRouter / OpenAI function-calling schemas for the 6 public property tools (§5.2).
 */
export const PUBLIC_PROPERTY_TOOL_SCHEMAS = [
  {
    type: "function",
    function: {
      name: "get_listing_facts",
      description:
        "Fetch typed fact states (confirmed, excluded, unknown, withheld) and caveat tokens from the listing dossier. Always call this before citing any property fact or price.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          field_keys: {
            type: "array",
            minItems: 1,
            maxItems: 8,
            items: { type: "string" },
            description: "Registry field keys to look up (max 8).",
          },
          calc_keys: {
            type: "array",
            maxItems: 2,
            items: { type: "string", enum: ["move_in_total", "monthly_total"] },
            description: "Optional derived cost calculations to include.",
          },
        },
        required: ["field_keys"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_tour_views",
      description:
        "List safe room view IDs and photo IDs from the published tour manifest before jumping to a room or opening a photo.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {},
      },
    },
  },
  {
    type: "function",
    function: {
      name: "suggest_room_jump",
      description:
        "Validate a room view_id against the tour manifest and queue a host command to jump the 3D walkthrough to that room.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          view_id: { type: "string", description: "Approved view_id from list_tour_views." },
        },
        required: ["view_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "suggest_photo",
      description:
        "Validate a photo_id against the tour manifest and queue a host command to open that original photo.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          photo_id: { type: "string", description: "Approved photo_id from list_tour_views." },
        },
        required: ["photo_id"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "record_unanswered_question",
      description:
        "Record an unanswered visitor question (unknown field or out-of-registry question) so the listing owner is notified and can reply.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          question_summary: {
            type: "string",
            description: "Short PII-free summary of the visitor's unanswered question.",
          },
          field_keys: {
            type: "array",
            maxItems: 5,
            items: { type: "string" },
            description: "Optional unknown field keys associated with the question.",
          },
        },
        required: ["question_summary"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "offer_lead_capture",
      description:
        "Queue a safe contact/viewing card so the visitor can leave their details for the lister without exposing owner contact details.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          reason: {
            type: "string",
            enum: ["viewing", "question", "offer"],
            description: "Visitor's intent for contacting the lister.",
          },
        },
        required: ["reason"],
      },
    },
  },
] as const;

export interface MutableTurnEvidence {
  readonly factKeysSeen: Set<string>;
  readonly calcKeysSeen: Set<string>;
  readonly viewIdsSeen: Set<string>;
  readonly photoIdsSeen: Set<string>;
  readonly faqIdsSeen: Set<string>;
  readonly recordedQuestionFieldKeys: Set<string>;
}

export function createEmptyTurnEvidence(): MutableTurnEvidence {
  return {
    factKeysSeen: new Set<string>(),
    calcKeysSeen: new Set<string>(),
    viewIdsSeen: new Set<string>(),
    photoIdsSeen: new Set<string>(),
    faqIdsSeen: new Set<string>(),
    recordedQuestionFieldKeys: new Set<string>(),
  };
}

export interface PublicPropertyToolContext {
  readonly turnId: string;
  readonly conversationId: string;
  /** Verified session token for `record_unanswered_question`. Never shown to the model or logged. */
  readonly sessionToken?: string | null;
  readonly listingId: string;
  readonly dossier: ListingDossierV1;
  readonly locale: Locale;
  readonly evidence: MutableTurnEvidence;
  readonly questionStore?: QuestionStore;
  readonly extraSensitiveUnits?: readonly string[];
  readonly activeViewId?: string | null;
  readonly now?: Date;
}

/**
 * Strict Fact / Effect Separation (§5.2, I4):
 * - `toModel` is serialized into the tool message seen by the LLM (compact facts/tokens ONLY).
 * - `effects` are queued ONLY for the host UI/tour bridge and are NEVER sent to any LLM.
 */
export interface PublicPropertyToolResult {
  readonly ok: boolean;
  readonly toModel: Record<string, unknown>;
  readonly effects: readonly HostEffect[];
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

/**
 * Only safe primitive/enum values may be shared with the model for reasoning.
 * Never exposes owner prose, unit numbers, stack codes, URLs, or storage paths (§5.1).
 */
function projectSafeValueForReasoning(
  fieldKey: string,
  value: unknown,
): number | boolean | string | null {
  if (fieldKey === "unit_number" || fieldKey === "fee_responsibility_note") {
    return null;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (typeof value === "string") {
    // Allow short enum/label strings only (e.g. "verified", "ResidentialLease", "Zurich 3")
    if (value.length <= 64 && !/https?:\/\//i.test(value)) {
      return value;
    }
    return null;
  }
  return null;
}

function resolveNoteRefChainKeys(
  dossier: ListingDossierV1,
  startFieldKey: string | null,
  startNoteRef: string | undefined,
): string[] {
  const refs: string[] = [];
  const visited = new Set<string>();
  if (startFieldKey) visited.add(startFieldKey);

  let current = startNoteRef;
  let depth = 0;
  while (current && !visited.has(current) && depth < 4) {
    visited.add(current);
    depth += 1;
    const target = dossier.fields[current];
    if (!target) break;
    if (target.state === "confirmed" || target.state === "excluded") {
      refs.push(current);
      current = target.note_ref;
    } else {
      break;
    }
  }
  return refs;
}

export async function executePublicPropertyTool(
  toolName: string,
  rawArgs: unknown,
  ctx: PublicPropertyToolContext,
): Promise<PublicPropertyToolResult> {
  switch (toolName as PublicPropertyToolName) {
    case "get_listing_facts": {
      const parsed = getListingFactsInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }

      const copy = getLocaleCopy(ctx.locale);
      const effects: HostEffect[] = [];
      const factsForModel: Record<string, unknown> = {};
      const invalidKeys: string[] = [];

      for (const fieldKey of parsed.data.field_keys) {
        const def = getFieldDefinition(fieldKey);
        if (!def) {
          invalidKeys.push(fieldKey);
          continue;
        }

        const entry = ctx.dossier.fields[fieldKey] ?? { state: "unknown" as const };

        // Enforce strict privacy for unit_number whenever not exact (§3.4.4, §5.1)
        if (
          fieldKey === "unit_number" &&
          (entry.state === "withheld" || ctx.dossier.unit_precision !== "exact")
        ) {
          factsForModel[fieldKey] = {
            state: "withheld",
            token: "{{unknown:unit_number}}",
          };
          continue;
        }

        if (entry.state === "confirmed" || entry.state === "excluded") {
          ctx.evidence.factKeysSeen.add(fieldKey);
          const noteRefKeys = resolveNoteRefChainKeys(
            ctx.dossier,
            fieldKey,
            entry.note_ref,
          );
          for (const refKey of noteRefKeys) {
            ctx.evidence.factKeysSeen.add(refKey);
          }

          const safeVal =
            entry.state === "confirmed"
              ? projectSafeValueForReasoning(fieldKey, entry.value)
              : false;

          factsForModel[fieldKey] = {
            state: entry.state,
            provenance: entry.provenance,
            token: `{{fact:${fieldKey}}}`,
            ...(safeVal !== null ? { value_for_reasoning: safeVal } : {}),
            ...(noteRefKeys.length > 0
              ? {
                  caveat_tokens: noteRefKeys.map((k) => `{{fact:${k}}}`),
                }
              : {}),
          };

          const display = formatDossierFactDisplay(fieldKey, entry, ctx.locale);
          const caveats = resolveFactCaveats(
            ctx.dossier,
            fieldKey,
            entry,
            ctx.locale,
          );
          if (display) {
            const label =
              fieldKey === "list_price"
                ? ctx.dossier.property_type === "ResidentialLease"
                  ? copy.listing.rent_price_label
                  : copy.listing.sale_price_label
                : ctx.locale === "vi"
                  ? def.label_vi
                  : def.label_en;
            effects.push({
              type: "fact.card",
              field_key: fieldKey,
              label,
              state: entry.state,
              display,
              provenance: entry.provenance,
              provenance_label:
                copy.listing.fact_states.provenance_labels[entry.provenance] ??
                entry.provenance,
              caveats,
            });
          }
        } else {
          factsForModel[fieldKey] = {
            state: entry.state,
            token: `{{unknown:${fieldKey}}}`,
          };
        }

        // Also expose matching published FAQ IDs (IDs only — owner prose never enters model context, §5.2)
        const matchingFaqs = (ctx.dossier.faq ?? []).filter(
          (f) => f.field_key === fieldKey,
        );
        if (matchingFaqs.length > 0) {
          for (const faq of matchingFaqs) {
            ctx.evidence.faqIdsSeen.add(faq.id);
          }
          (factsForModel[fieldKey] as Record<string, unknown>).faq_tokens =
            matchingFaqs.map((f) => `{{faq:${f.id}}}`);
        }
      }

      const calcsForModel: Record<string, unknown> = {};
      for (const calcKey of parsed.data.calc_keys ?? []) {
        const calc = ctx.dossier.calc?.[calcKey];
        if (!calc) {
          calcsForModel[calcKey] = { state: "unknown" };
          continue;
        }
        ctx.evidence.calcKeysSeen.add(calcKey);
        const noteRefKeys = resolveNoteRefChainKeys(
          ctx.dossier,
          null,
          calc.note_ref,
        );
        for (const refKey of noteRefKeys) {
          ctx.evidence.factKeysSeen.add(refKey);
        }

        calcsForModel[calcKey] = {
          state: "confirmed",
          token: `{{calc:${calcKey}}}`,
          value_for_reasoning: calc.value,
          currency: calc.currency,
          inputs: calc.inputs,
          ...(noteRefKeys.length > 0
            ? { caveat_tokens: noteRefKeys.map((k) => `{{fact:${k}}}`) }
            : {}),
        };

        const display =
          (calc.display && (calc.display[ctx.locale] || calc.display.vi)) ||
          `${calc.value.toLocaleString(ctx.locale === "vi" ? "vi-VN" : "en-US")} ${calc.currency}`;
        const caveats = resolveFactCaveats(
          ctx.dossier,
          null,
          { note_ref: calc.note_ref },
          ctx.locale,
        );

        effects.push({
          type: "calc.card",
          calc_key: calcKey,
          value: calc.value,
          currency: calc.currency,
          display,
          inputs: [...calc.inputs],
          caveats,
        });
      }

      return {
        ok: true,
        toModel: {
          ok: true,
          facts: factsForModel,
          ...(Object.keys(calcsForModel).length > 0 ? { calcs: calcsForModel } : {}),
          ...(invalidKeys.length > 0 ? { invalid_keys: invalidKeys } : {}),
        },
        effects,
      };
    }

    case "list_tour_views": {
      const parsed = listTourViewsInputSchema.safeParse(rawArgs ?? {});
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }

      const views = ctx.dossier.tour.views.map((v) => ({
        view_id: v.id,
        label_vi: v.label.vi,
        label_en: v.label.en,
        token: `{{view:${v.id}}}`,
      }));

      // Opaque photo IDs + safe labels ONLY (zero storage paths, URLs, or filenames)
      const photos = ctx.dossier.media
        .filter((m) => m.media_category === "Photo" && Boolean(m.photo_id))
        .map((m) => ({
          photo_id: m.photo_id!,
          view_id: m.view_id ?? null,
          label_vi: m.short_description_vi || m.short_description || m.media_key,
          label_en: m.short_description || m.short_description_vi || m.media_key,
          token: `{{photo:${m.photo_id!}}}`,
        }));

      return {
        ok: true,
        toModel: {
          ok: true,
          views,
          photos,
        },
        effects: [],
      };
    }

    case "suggest_room_jump": {
      const parsed = suggestRoomJumpInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }

      const view = ctx.dossier.tour.views.find(
        (v) => v.id === parsed.data.view_id,
      );
      if (!view) {
        return {
          ok: false,
          toModel: { ok: false, reason: "unknown_view" },
          effects: [],
        };
      }

      ctx.evidence.viewIdsSeen.add(view.id);
      const label = view.label[ctx.locale] || view.label.vi || view.label.en;
      return {
        ok: true,
        toModel: {
          ok: true,
          view_id: view.id,
          token: `{{view:${view.id}}}`,
        },
        effects: [
          {
            type: "tour.jump",
            effect_id: deterministicEffectId(ctx.turnId, "tour.jump", view.id),
            view_id: view.id,
            label,
          },
        ],
      };
    }

    case "suggest_photo": {
      const parsed = suggestPhotoInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }

      const photo = ctx.dossier.media.find(
        (m) =>
          m.media_category === "Photo" &&
          m.photo_id === parsed.data.photo_id,
      );
      if (!photo || !photo.photo_id) {
        return {
          ok: false,
          toModel: { ok: false, reason: "unknown_photo" },
          effects: [],
        };
      }

      ctx.evidence.photoIdsSeen.add(photo.photo_id);
      const label =
        ctx.locale === "vi"
          ? photo.short_description_vi || photo.short_description || photo.media_key
          : photo.short_description || photo.short_description_vi || photo.media_key;

      return {
        ok: true,
        toModel: {
          ok: true,
          photo_id: photo.photo_id,
          view_id: photo.view_id ?? null,
          token: `{{photo:${photo.photo_id}}}`,
        },
        effects: [
          {
            type: "tour.open_photo",
            effect_id: deterministicEffectId(
              ctx.turnId,
              "tour.open_photo",
              photo.photo_id,
            ),
            photo_id: photo.photo_id,
            view_id: photo.view_id ?? null,
            label,
          },
        ],
      };
    }

    case "record_unanswered_question": {
      const parsed = recordUnansweredQuestionInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }

      const sensitiveUnits = collectSensitiveUnitStrings(
        ctx.dossier,
        ctx.extraSensitiveUnits,
      );
      const scrubbed = redactForModelAndStorage(parsed.data.question_summary, {
        sensitiveUnitStrings: sensitiveUnits,
        maxLength: 500,
      }).text;

      if (!scrubbed) {
        return {
          ok: false,
          toModel: { ok: false, reason: "empty_question_after_scrub" },
          effects: [],
        };
      }

      // Only accept unknown registry keys for escalation (never overwrite/escalate confirmed facts)
      const escalatableFieldKeys = (parsed.data.field_keys ?? []).filter(
        (key) => {
          const def = getFieldDefinition(key);
          if (!def) return false;
          const entry = ctx.dossier.fields[key];
          return !entry || entry.state === "unknown";
        },
      );

      const primaryFieldKey = escalatableFieldKeys[0] ?? null;
      let questionId: string | null = null;
      let recorded = false;

      if (ctx.questionStore) {
        const res = await ctx.questionStore.createOrJoinQuestion({
          listingSlug: ctx.dossier.slug,
          questionText: scrubbed,
          explicitFieldKey: primaryFieldKey,
          locale: ctx.locale,
          sessionToken: ctx.sessionToken ?? null,
          visitorId: randomUUID(),
          conversationId: ctx.conversationId,
          notifyEmail: null,
          notifyConsentedAt: null,
          noticeVersion: null,
          noticeDigest: null,
          now: ctx.now ?? new Date(),
        });
        if (res.found) {
          questionId = res.questionId;
          recorded = true;
        }
      } else {
        recorded = true;
      }

      for (const k of escalatableFieldKeys) {
        ctx.evidence.recordedQuestionFieldKeys.add(k);
      }

      return {
        ok: true,
        toModel: {
          ok: true,
          recorded,
          field_keys: escalatableFieldKeys,
          tokens: escalatableFieldKeys.map((k) => `{{unknown:${k}}}`),
        },
        effects: [
          {
            type: "question.card",
            question_id: questionId,
            field_keys: escalatableFieldKeys,
            summary: scrubbed,
            recorded,
          },
        ],
      };
    }

    case "offer_lead_capture": {
      const parsed = offerLeadCaptureInputSchema.safeParse(rawArgs);
      if (!parsed.success) {
        return {
          ok: false,
          toModel: { ok: false, reason: "invalid_arguments" },
          effects: [],
        };
      }

      return {
        ok: true,
        toModel: {
          ok: true,
          state: "lead_offer_queued",
          reason: parsed.data.reason,
        },
        effects: [
          {
            type: "lead.offer",
            reason: parsed.data.reason,
            listing_slug: ctx.dossier.slug,
            view_id: ctx.activeViewId ?? null,
          },
        ],
      };
    }

    default:
      return {
        ok: false,
        toModel: { ok: false, reason: "unknown_tool" },
        effects: [],
      };
  }
}
