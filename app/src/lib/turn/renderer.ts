import {
  getFieldDefinition,
  getLocaleCopy,
  interpolateCopy,
} from "@/lib/mira/contracts";
import { isRedundantCaveatBadge, joinCaveats } from "@/lib/listings/caveats";
import { containsUnsafeHtml } from "@/lib/mira/normalize";
import type {
  CalcEntry,
  FactEntry,
  I18nText,
  ListingDossierV1,
  Locale,
} from "@/lib/mira/types";
import type {
  ParsedToken,
  RenderedTokenTrace,
  RenderResult,
  TokenKind,
} from "./types";

const VALID_TOKEN_KINDS = new Set<TokenKind>([
  "fact",
  "calc",
  "unknown",
  "faq",
  "view",
  "photo",
  "caveat",
]);

const TOKEN_RE = /\{\{([a-z_]+):([A-Za-z0-9_.-]+)\}\}/g;
const NUMBER_EXTRACT_RE = /\d+(?:[.,]\d+)*/g;
const SINGLE_BRACE_TOKEN_RE = /\{(?:fact|calc|unknown|faq|view|photo|caveat|claim)\s*:[^}]*\}/i;
const STRAY_BRACE_TEMPLATE_RE = /\{[a-z_]+:[A-Za-z0-9_.-]*\}/i;
const PRODUCT_3D_RE = /\b3D\b/g;

export function pickI18nText(
  value: string | I18nText | undefined,
  locale: Locale,
): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  return value[locale] || value.vi || value.en || null;
}

/**
 * Parse all syntactically valid canonical tokens in a draft string.
 */
export function parseMiraTokens(text: string): ParsedToken[] {
  const tokens: ParsedToken[] = [];
  for (const match of text.matchAll(TOKEN_RE)) {
    const kind = match[1] as TokenKind;
    const key = match[2] ?? "";
    if (VALID_TOKEN_KINDS.has(kind) && key.length > 0) {
      tokens.push({
        raw: match[0],
        kind,
        key,
        index: match.index ?? 0,
      });
    }
  }
  return tokens;
}

/**
 * Detect any malformed or disallowed template syntax in a draft string.
 * Catches unclosed braces, unknown token prefixes, empty keys, single-brace
 * templates (`{fact:list_price}`), spaces inside tokens, or nested tokens.
 */
export function findMalformedTokens(text: string): string[] {
  const issues: string[] = [];

  // Replace valid tokens with safe placeholder markers first
  const remainder = text.replace(TOKEN_RE, (full, kind: string) =>
    VALID_TOKEN_KINDS.has(kind as TokenKind) ? " " : full,
  );

  if (remainder.includes("{{") || remainder.includes("}}")) {
    issues.push("malformed_double_brace_token");
  }

  if (SINGLE_BRACE_TOKEN_RE.test(remainder)) {
    issues.push("malformed_single_brace_token");
  }

  // Catch any stray template-like `{key}` or `{{...`
  if (STRAY_BRACE_TEMPLATE_RE.test(remainder)) {
    issues.push("malformed_brace_template");
  }

  return issues;
}

/**
 * Format a `confirmed` or `excluded` fact entry strictly from the dossier.
 */
export function formatDossierFactDisplay(
  fieldKey: string,
  entry: FactEntry,
  locale: Locale,
): string | null {
  if (entry.state === "unknown" || entry.state === "withheld") {
    return null;
  }

  const explicit = pickI18nText(entry.display, locale);
  if (explicit) return explicit;

  if (entry.state === "excluded") {
    const copy = getLocaleCopy(locale);
    return copy.listing.fact_states.excluded_badge;
  }

  const val = entry.value;
  if (typeof val === "string") return val;
  if (typeof val === "number") return String(val);
  if (typeof val === "boolean") {
    return locale === "vi" ? "Có" : "Yes";
  }
  if (Array.isArray(val)) {
    return val
      .map((item) => (typeof item === "string" ? item : item.item))
      .join(", ");
  }
  if (val && typeof val === "object" && "vi" in val && "en" in val) {
    return val[locale];
  }
  return fieldKey;
}

/**
 * Follow `note_ref` chains (e.g. `list_price` -> `taxes_and_fees_included` ->
 * `fee_responsibility_note`) and direct `note` caveats without cycles (§3.4.7, §4.9).
 */
export function resolveFactCaveats(
  dossier: ListingDossierV1,
  fieldKey: string | null,
  entry: { note?: string | I18nText; note_ref?: string },
  locale: Locale,
  alreadyMentionedFactKeys?: ReadonlySet<string>,
): string[] {
  const caveats: string[] = [];
  const seenText = new Set<string>();
  const visitedRefs = new Set<string>();
  if (fieldKey) visitedRefs.add(fieldKey);

  const pushUnique = (text: string | null) => {
    if (!text) return;
    const trimmed = text.trim();
    if (!trimmed || seenText.has(trimmed)) return;
    seenText.add(trimmed);
    caveats.push(trimmed);
  };

  pushUnique(pickI18nText(entry.note, locale));

  let currentRef = entry.note_ref;
  let depth = 0;
  while (currentRef && !visitedRefs.has(currentRef) && depth < 4) {
    visitedRefs.add(currentRef);
    depth += 1;
    const referenced = dossier.fields[currentRef];
    if (!referenced) break;
    if (referenced.state === "confirmed" || referenced.state === "excluded") {
      // Stop traversing when the referenced fact is already rendered explicitly in the same reply,
      // because that token will emit its own display and downstream note_ref chain.
      if (alreadyMentionedFactKeys?.has(currentRef)) {
        break;
      }
      pushUnique(formatDossierFactDisplay(currentRef, referenced, locale));
      pushUnique(pickI18nText(referenced.note, locale));
      currentRef = referenced.note_ref;
    } else {
      break;
    }
  }

  return caveats;
}

function formatCalcDisplay(
  dossier: ListingDossierV1,
  calc: CalcEntry,
  locale: Locale,
  alreadyMentionedFactKeys?: ReadonlySet<string>,
): string {
  const base =
    pickI18nText(calc.display, locale) ??
    `${calc.value.toLocaleString(locale === "vi" ? "vi-VN" : "en-US")} ${calc.currency}`;
  const caveats = resolveFactCaveats(
    dossier,
    null,
    { note_ref: calc.note_ref },
    locale,
    alreadyMentionedFactKeys,
  );
  if (caveats.length === 0) return base;
  return `${base} (${joinCaveats(caveats)})`;
}

export interface RenderOptions {
  /** Field keys whose unanswered questions were durably recorded during this turn. */
  readonly recordedQuestionFieldKeys?: ReadonlySet<string>;
}

/**
 * Deterministic Zero-Model Token Renderer (§5.2, §5.3.1 G7).
 *
 * - Applies G7 auto-fix: appends `{{caveat:dimensions}}` when `{{fact:living_area}}`
 *   is present without a dimension caveat.
 * - Single-pass non-recursive token expansion (owner text can never inject tokens).
 * - Returns full numeric provenance trace so every rendered number traces to a dossier token.
 */
export function renderMiraTokens(
  draft: string,
  dossier: ListingDossierV1,
  locale: Locale,
  options: RenderOptions = {},
): RenderResult {
  const malformed = findMalformedTokens(draft);
  if (malformed.length > 0) {
    return {
      ok: false,
      text: "",
      canonicalText: draft,
      traces: [],
      errors: malformed,
    };
  }

  let canonicalText = draft.trim();
  const tokens = parseMiraTokens(canonicalText);
  let hasAreaToken = false;
  let hasDimCaveat = false;
  const explicitlyMentionedFactKeys = new Set<string>();
  for (const t of tokens) {
    if (t.kind === "fact") {
      explicitlyMentionedFactKeys.add(t.key);
      if (t.key === "living_area") hasAreaToken = true;
    } else if (t.kind === "caveat" && t.key === "dimensions") {
      hasDimCaveat = true;
    }
  }

  // G7 Auto-fix: whenever living_area is rendered, guarantee the dimension caveat is included
  if (hasAreaToken && !hasDimCaveat && dossier.caveats?.dimensions) {
    canonicalText = `${canonicalText} {{caveat:dimensions}}`;
  }

  const copy = getLocaleCopy(locale);
  const errors: string[] = [];
  const traces: RenderedTokenTrace[] = [];

  // Single-pass deterministic substitution (never re-scans substituted values)
  const rendered = canonicalText.replace(
    TOKEN_RE,
    (full, rawKind: string, key: string) => {
      const kind = rawKind as TokenKind;
      let replacement: string | null = null;

      switch (kind) {
        case "fact": {
          const entry = dossier.fields[key];
          if (!entry || (entry.state !== "confirmed" && entry.state !== "excluded")) {
            errors.push(`unresolved_fact_token:${key}`);
            return full;
          }
          const display = formatDossierFactDisplay(key, entry, locale);
          if (!display || containsUnsafeHtml(display)) {
            errors.push(`invalid_fact_display:${key}`);
            return full;
          }
          const caveats = resolveFactCaveats(
            dossier,
            key,
            entry,
            locale,
            explicitlyMentionedFactKeys,
          );
          if (caveats.length === 0) {
            replacement = display;
          } else if (isRedundantCaveatBadge(display, caveats[0]!)) {
            replacement = joinCaveats(caveats);
          } else {
            replacement = `${display} (${joinCaveats(caveats)})`;
          }
          break;
        }

        case "calc": {
          const calc =
            key === "move_in_total"
              ? dossier.calc?.move_in_total
              : key === "monthly_total"
                ? dossier.calc?.monthly_total
                : undefined;
          if (!calc) {
            errors.push(`unresolved_calc_token:${key}`);
            return full;
          }
          replacement = formatCalcDisplay(
            dossier,
            calc,
            locale,
            explicitlyMentionedFactKeys,
          );
          break;
        }

        case "unknown": {
          const entry = dossier.fields[key] ?? { state: "unknown" as const };
          if (entry.state !== "unknown" && entry.state !== "withheld") {
            errors.push(`unknown_token_for_known_field:${key}`);
            return full;
          }
          const def = getFieldDefinition(key);
          const fieldLabel = def
            ? locale === "vi"
              ? def.label_vi
              : def.label_en
            : key;

          if (entry.state === "withheld") {
            replacement = interpolateCopy(copy.mira.responses.withheld_notice, {
              field: fieldLabel,
            });
          } else {
            const template = options.recordedQuestionFieldKeys?.has(key)
              ? copy.mira.responses.unknown_recorded
              : copy.mira.responses.unknown_not_recorded;
            replacement = interpolateCopy(template, { field: fieldLabel });
          }
          break;
        }

        case "faq": {
          const faq = (dossier.faq ?? []).find((item) => item.id === key);
          if (!faq) {
            errors.push(`unresolved_faq_token:${key}`);
            return full;
          }
          const ans = faq.answer[locale] || faq.answer.vi || faq.answer.en;
          if (!ans || containsUnsafeHtml(ans)) {
            errors.push(`unsafe_faq_answer:${key}`);
            return full;
          }
          replacement = ans;
          break;
        }

        case "view": {
          const view = dossier.tour.views.find((v) => v.id === key);
          if (!view) {
            errors.push(`unresolved_view_token:${key}`);
            return full;
          }
          replacement = view.label[locale] || view.label.vi || view.label.en;
          break;
        }

        case "photo": {
          const photo = dossier.media.find(
            (m) => m.media_category === "Photo" && m.photo_id === key,
          );
          if (!photo) {
            errors.push(`unresolved_photo_token:${key}`);
            return full;
          }
          replacement =
            locale === "vi"
              ? photo.short_description_vi || photo.short_description || photo.media_key
              : photo.short_description || photo.short_description_vi || photo.media_key;
          break;
        }

        case "caveat": {
          if (key !== "dimensions" || !dossier.caveats?.dimensions) {
            errors.push(`unresolved_caveat_token:${key}`);
            return full;
          }
          replacement = pickI18nText(dossier.caveats.dimensions, locale);
          if (!replacement) {
            errors.push(`empty_caveat_token:${key}`);
            return full;
          }
          break;
        }

        default: {
          errors.push(`unknown_token_kind:${rawKind}`);
          return full;
        }
      }

      const nums = replacement.match(NUMBER_EXTRACT_RE) ?? [];
      traces.push({
        token: full,
        kind,
        key,
        rendered: replacement,
        numbers: nums,
      });

      return replacement;
    },
  );

  if (errors.length > 0) {
    return {
      ok: false,
      text: "",
      canonicalText,
      traces,
      errors,
    };
  }

  // Final safety check: no unresolved `{{...}}` should remain
  if (rendered.includes("{{") || rendered.includes("}}")) {
    return {
      ok: false,
      text: "",
      canonicalText,
      traces,
      errors: ["unexpanded_token_remaining"],
    };
  }

  return {
    ok: true,
    text: rendered,
    canonicalText,
    traces,
    errors: [],
  };
}

/**
 * Verify that EVERY numeric sequence appearing in rendered text came from one of
 * the rendered dossier tokens (excluding benign product term "3D" inside locked copy).
 */
export function verifyAllRenderedNumbersTraced(result: RenderResult): {
  ok: boolean;
  untracedNumbers: string[];
} {
  if (!result.ok) {
    return { ok: false, untracedNumbers: ["render_failed"] };
  }

  // Strip the locked product phrase "3D" before auditing numeric figures
  const cleanedText = result.text.replace(PRODUCT_3D_RE, "");
  const allNumbersInText = cleanedText.match(NUMBER_EXTRACT_RE) ?? [];
  if (allNumbersInText.length === 0) {
    return { ok: true, untracedNumbers: [] };
  }

  const allowedPool = new Map<string, number>();
  for (const trace of result.traces) {
    const cleanedToken = trace.rendered.replace(PRODUCT_3D_RE, "");
    for (const num of cleanedToken.match(NUMBER_EXTRACT_RE) ?? []) {
      allowedPool.set(num, (allowedPool.get(num) ?? 0) + 1);
    }
  }

  const untraced: string[] = [];
  for (const num of allNumbersInText) {
    const rem = allowedPool.get(num) ?? 0;
    if (rem > 0) {
      allowedPool.set(num, rem - 1);
    } else {
      untraced.push(num);
    }
  }

  return {
    ok: untraced.length === 0,
    untracedNumbers: untraced,
  };
}
