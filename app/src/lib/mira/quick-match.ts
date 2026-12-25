import {
  getFieldDefinition,
  getFieldRegistry,
  getLocaleCopy,
  interpolateCopy,
} from "./contracts";
import { detectLocale, normalizeForMatching } from "./normalize";
import type {
  CalcEntry,
  FactEntry,
  FieldDefinition,
  I18nText,
  ListingDossierV1,
  Locale,
  QuickCalcCard,
  QuickCard,
  QuickEffect,
  QuickFactCard,
  QuickFaqCard,
  QuickMatchKind,
  QuickMatchResult,
} from "./types";

interface CompiledPhrase {
  fieldKey: string;
  sort: number;
  normalized: string;
  tokenLength: number;
  charLength: number;
}

interface SpanMatch {
  fieldKey: string;
  sort: number;
  start: number;
  end: number;
  phrase: string;
}

const MOVE_IN_TOTAL_PHRASES = [
  "tong tien can dong luc nhan nha",
  "tong tien can dong",
  "tong tien luc nhan nha",
  "tong tien nhan nha",
  "tong du kien khi nhan nha",
  "tong dong luc nhan nha",
  "move in subtotal",
  "move in total",
  "total move in cost",
  "total upfront cost",
] as const;

const TOUR_JUMP_PREFIXES = [
  "xem",
  "mo",
  "di toi",
  "den",
  "vao",
  "cho xem",
  "show",
  "show me",
  "jump to",
  "go to",
  "open",
  "view",
  "see",
] as const;

const PHOTO_INTENT_TOKENS = [
  "anh",
  "hinh",
  "photo",
  "picture",
  "image",
] as const;

let cachedDefaultCompiledPhrases: CompiledPhrase[] | null = null;

function compilePhrases(fields: readonly FieldDefinition[]): CompiledPhrase[] {
  const seen = new Set<string>();
  const compiled: CompiledPhrase[] = [];

  for (const field of fields) {
    const rawPhrases = [...field.detect_vi, ...field.detect_en];
    for (const raw of rawPhrases) {
      const normalized = normalizeForMatching(raw);
      if (!normalized) continue;
      const dedupe = `${field.key}\0${normalized}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      compiled.push({
        fieldKey: field.key,
        sort: field.sort,
        normalized,
        tokenLength: normalized.split(" ").length,
        charLength: normalized.length,
      });
    }
  }

  // Sort longest phrases first for deterministic span resolution
  compiled.sort(
    (a, b) =>
      b.charLength - a.charLength ||
      b.tokenLength - a.tokenLength ||
      a.sort - b.sort,
  );
  return compiled;
}

function getCompiledPhrases(
  fields?: readonly FieldDefinition[],
): CompiledPhrase[] {
  if (fields) {
    return compilePhrases(fields);
  }
  if (!cachedDefaultCompiledPhrases) {
    cachedDefaultCompiledPhrases = compilePhrases(getFieldRegistry());
  }
  return cachedDefaultCompiledPhrases;
}

/**
 * Find all word-boundary occurrences of `needle` inside normalized `haystack`.
 */
function findBoundaryMatches(
  haystack: string,
  needle: string,
): Array<{ start: number; end: number }> {
  const results: Array<{ start: number; end: number }> = [];
  if (!haystack || !needle) return results;

  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) break;
    const beforeOk = idx === 0 || haystack[idx - 1] === " ";
    const end = idx + needle.length;
    const afterOk = end === haystack.length || haystack[end] === " ";
    if (beforeOk && afterOk) {
      results.push({ start: idx, end });
    }
    fromIndex = idx + 1;
  }
  return results;
}

/**
 * Deterministically detect registry field keys mentioned in visitor text.
 * Resolves overlapping spans by keeping longer, more specific phrases so e.g.
 * "parking spaces" matches `parking_total` without spuriously adding `parking_policy`,
 * and "danh sách nội thất" matches `furniture_items` without duplicating `furnishing_level`.
 */
export function detectFieldKeys(
  text: string,
  fields?: readonly FieldDefinition[],
): string[] {
  const normalized = normalizeForMatching(text);
  if (!normalized) return [];

  const phrases = getCompiledPhrases(fields);
  const rawMatches: SpanMatch[] = [];

  for (const phrase of phrases) {
    const spans = findBoundaryMatches(normalized, phrase.normalized);
    for (const span of spans) {
      rawMatches.push({
        fieldKey: phrase.fieldKey,
        sort: phrase.sort,
        start: span.start,
        end: span.end,
        phrase: phrase.normalized,
      });
    }
  }

  if (rawMatches.length === 0) return [];

  // Prefer longer spans; remove any shorter match strictly contained in a longer match
  // from another field (or overlapping with a longer match).
  rawMatches.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) || a.start - b.start || a.sort - b.sort,
  );

  const kept: SpanMatch[] = [];
  for (const candidate of rawMatches) {
    const subsumedByDifferentField = kept.some(
      (existing) =>
        existing.fieldKey !== candidate.fieldKey &&
        existing.start <= candidate.start &&
        existing.end >= candidate.end,
    );
    if (subsumedByDifferentField) {
      continue;
    }
    kept.push(candidate);
  }

  // Order unique field keys by earliest appearance in text (tie-break by registry sort)
  const firstPos = new Map<string, { start: number; sort: number }>();
  for (const match of kept) {
    const prev = firstPos.get(match.fieldKey);
    if (!prev || match.start < prev.start) {
      firstPos.set(match.fieldKey, { start: match.start, sort: match.sort });
    }
  }

  return [...firstPos.entries()]
    .sort((a, b) => a[1].start - b[1].start || a[1].sort - b[1].sort)
    .map(([fieldKey]) => fieldKey);
}

function matchesMoveInTotal(normalized: string): boolean {
  return MOVE_IN_TOTAL_PHRASES.some(
    (phrase) => findBoundaryMatches(normalized, phrase).length > 0,
  );
}

function pickI18n(value: string | I18nText | undefined, locale: Locale): string | null {
  if (!value) return null;
  if (typeof value === "string") return value;
  return value[locale] || value.vi || value.en || null;
}

function formatFactDisplay(
  fieldKey: string,
  entry: FactEntry,
  locale: Locale,
): string | null {
  if (entry.state === "unknown" || entry.state === "withheld") {
    return null;
  }

  const explicit = pickI18n(entry.display, locale);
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
 * Follow `note_ref` chains (e.g. list_price -> taxes_and_fees_included -> fee_responsibility_note)
 * and direct `note` / dimension caveats without cycles (§3.4.7, §4.9).
 */
function resolveCaveats(
  dossier: ListingDossierV1,
  fieldKey: string | null,
  entry: { note?: string | I18nText; note_ref?: string },
  locale: Locale,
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

  pushUnique(pickI18n(entry.note, locale));

  let currentRef = entry.note_ref;
  let depth = 0;
  while (currentRef && !visitedRefs.has(currentRef) && depth < 4) {
    visitedRefs.add(currentRef);
    depth += 1;
    const referenced = dossier.fields[currentRef];
    if (!referenced) break;
    if (referenced.state === "confirmed" || referenced.state === "excluded") {
      pushUnique(formatFactDisplay(currentRef, referenced, locale));
      pushUnique(pickI18n(referenced.note, locale));
      currentRef = referenced.note_ref;
    } else {
      break;
    }
  }

  if (fieldKey === "living_area" && dossier.caveats?.dimensions) {
    pushUnique(pickI18n(dossier.caveats.dimensions, locale));
  }

  return caveats;
}

function buildFactCard(
  dossier: ListingDossierV1,
  fieldKey: string,
  locale: Locale,
): QuickFactCard {
  const def = getFieldDefinition(fieldKey);
  const copy = getLocaleCopy(locale);
  // The registry names a price for both kinds of listing. A visitor reads the word for this one.
  const label =
    fieldKey === "list_price"
      ? dossier.property_type === "ResidentialLease"
        ? copy.listing.rent_price_label
        : copy.listing.sale_price_label
      : def
        ? locale === "vi"
          ? def.label_vi
          : def.label_en
        : fieldKey;
  const entry: FactEntry = dossier.fields[fieldKey] ?? { state: "unknown" };

  if (entry.state === "confirmed" || entry.state === "excluded") {
    const provenanceLabel =
      copy.listing.fact_states.provenance_labels[entry.provenance] ??
      entry.provenance;
    const display = formatFactDisplay(fieldKey, entry, locale);
    const caveats = resolveCaveats(dossier, fieldKey, entry, locale);
    return {
      kind: "fact.card",
      field_key: fieldKey,
      label,
      state: entry.state,
      display,
      provenance: entry.provenance,
      provenance_label: provenanceLabel,
      caveats,
      escalatable: false,
      offer_contact: false,
    };
  }

  if (entry.state === "withheld") {
    return {
      kind: "fact.card",
      field_key: fieldKey,
      label,
      state: "withheld",
      display: copy.listing.fact_states.withheld_badge,
      provenance: null,
      provenance_label: null,
      caveats: [],
      escalatable: false,
      offer_contact: true,
    };
  }

  return {
    kind: "fact.card",
    field_key: fieldKey,
    label,
    state: "unknown",
    display: copy.listing.fact_states.unknown_badge,
    provenance: null,
    provenance_label: null,
    caveats: [],
    escalatable: true,
    offer_contact: false,
  };
}

function findMatchingFaqs(
  dossier: ListingDossierV1,
  fieldKeys: readonly string[],
  normalizedQuestion: string,
  locale: Locale,
): QuickFaqCard[] {
  if (!Array.isArray(dossier.faq) || dossier.faq.length === 0) return [];
  const keySet = new Set(fieldKeys);
  const results: QuickFaqCard[] = [];

  for (const faq of dossier.faq) {
    const matchedByField = Boolean(faq.field_key && keySet.has(faq.field_key));
    const normVi = normalizeForMatching(faq.question.vi);
    const normEn = normalizeForMatching(faq.question.en);
    const matchedByText =
      normalizedQuestion.length >= 6 &&
      (normalizedQuestion === normVi || normalizedQuestion === normEn);

    if (matchedByField || matchedByText) {
      results.push({
        kind: "faq.card",
        faq_id: faq.id,
        field_key: faq.field_key ?? null,
        question: faq.question[locale] || faq.question.vi,
        answer: faq.answer[locale] || faq.answer.vi,
        answered_at: faq.answered_at,
      });
    }
  }
  return results;
}

function matchTourOrPhotoCommand(
  dossier: ListingDossierV1,
  normalizedText: string,
  locale: Locale,
): QuickEffect | null {
  if (!normalizedText) return null;

  const hasJumpIntent = TOUR_JUMP_PREFIXES.some(
    (prefix) =>
      normalizedText.startsWith(`${prefix} `) ||
      findBoundaryMatches(normalizedText, prefix).length > 0,
  );
  const hasPhotoIntent = PHOTO_INTENT_TOKENS.some(
    (tok) => findBoundaryMatches(normalizedText, tok).length > 0,
  );

  // Check photos first if photo intent is explicitly stated
  if (hasPhotoIntent) {
    for (const item of dossier.media) {
      if (item.media_category !== "Photo" || !item.photo_id) continue;
      const candidates = [
        item.short_description ? normalizeForMatching(item.short_description) : "",
        item.short_description_vi
          ? normalizeForMatching(item.short_description_vi)
          : "",
      ].filter(Boolean);

      for (const labelNorm of candidates) {
        if (findBoundaryMatches(normalizedText, labelNorm).length > 0) {
          return {
            kind: "tour.command",
            cmd: "open_photo",
            photo_id: item.photo_id,
            view_id: item.view_id ?? null,
            label:
              locale === "vi"
                ? item.short_description_vi || item.short_description || item.media_key
                : item.short_description || item.short_description_vi || item.media_key,
          };
        }
      }
    }
  }

  // Check views (exact match OR explicit jump/view intent + view label)
  for (const view of dossier.tour.views) {
    const normVi = normalizeForMatching(view.label.vi);
    const normEn = normalizeForMatching(view.label.en);
    const exactMatch = normalizedText === normVi || normalizedText === normEn;
    const intentMatch =
      hasJumpIntent &&
      ((normVi.length > 0 && findBoundaryMatches(normalizedText, normVi).length > 0) ||
        (normEn.length > 0 && findBoundaryMatches(normalizedText, normEn).length > 0));

    if (exactMatch || intentMatch) {
      return {
        kind: "tour.command",
        cmd: "jump",
        view_id: view.id,
        label: view.label[locale] || view.label.vi,
      };
    }
  }

  return null;
}

function buildMoveInCalcCard(
  dossier: ListingDossierV1,
  calc: CalcEntry,
  locale: Locale,
): QuickCalcCard {
  const display =
    pickI18n(calc.display, locale) ??
    `${calc.value.toLocaleString(locale === "vi" ? "vi-VN" : "en-US")} ${calc.currency}`;
  const caveats = resolveCaveats(dossier, null, { note_ref: calc.note_ref }, locale);
  return {
    kind: "calc.card",
    calc_key: "move_in_total",
    value: calc.value,
    currency: calc.currency,
    display,
    inputs: [...calc.inputs],
    caveats,
  };
}

function renderCardSummary(card: QuickFactCard, locale: Locale): string {
  const copy = getLocaleCopy(locale);

  if (card.state === "confirmed") {
    const base = `${card.label}: ${card.display ?? ""}`;
    if (card.caveats.length > 0) {
      return `${base} (${card.caveats.join(" ")})`;
    }
    return base;
  }

  if (card.state === "excluded") {
    const base = `${copy.mira.responses.excluded_prefix} — ${card.label}: ${card.display ?? ""}`;
    if (card.caveats.length > 0) {
      return `${base}. ${card.caveats.join(" ")}`;
    }
    return base;
  }

  if (card.state === "withheld") {
    return interpolateCopy(copy.mira.responses.withheld_notice, {
      field: card.label,
    });
  }

  return interpolateCopy(copy.mira.responses.unknown_not_recorded, {
    field: card.label,
  });
}

export interface QuickMatchOptions {
  locale?: Locale;
  fields?: readonly FieldDefinition[];
}

/**
 * Tier-0 Zero-LLM Deterministic Quick Matcher (§4.8, §5.3).
 *
 * Pure table lookup against `contracts/listing-fields.seed.json` and a
 * `mirasa.listing/1` dossier. Never invokes any external LLM or invents values.
 */
export function matchQuickQuestion(
  dossier: ListingDossierV1,
  text: string,
  options: QuickMatchOptions = {},
): QuickMatchResult {
  const locale: Locale = options.locale ?? detectLocale(text);
  const copy = getLocaleCopy(locale);
  const normalized = normalizeForMatching(text);

  // 0. Check explicit room/photo tour navigation commands first so requests like
  // "Open master bedroom photo" or "Xem phòng ngủ Master" route to tour commands
  // instead of being mistaken for bedroom count questions.
  const tourEffect = matchTourOrPhotoCommand(dossier, normalized, locale);
  if (tourEffect) {
    const answerText =
      tourEffect.kind === "tour.command" && tourEffect.cmd === "jump"
        ? interpolateCopy(copy.mira.responses.room_jumped, {
            room: tourEffect.label,
          })
        : tourEffect.kind === "tour.command" && tourEffect.cmd === "open_photo"
          ? interpolateCopy(copy.mira.responses.photo_opened, {
              label: tourEffect.label,
            })
          : "";
    return {
      kind: "tour_command",
      locale,
      dossier_version: dossier.version,
      field_keys: [],
      answered_field_keys: [],
      unknown_field_keys: [],
      withheld_field_keys: [],
      escalatable: false,
      offer_contact: false,
      answer_text: answerText,
      cards: [],
      effects: [tourEffect],
      zero_llm: true,
    };
  }

  const matchedFieldKeys = detectFieldKeys(text, options.fields);

  // 1. Check derived move-in subtotal when explicitly asked and no multi-field query overrides it
  if (matchedFieldKeys.length === 0 && matchesMoveInTotal(normalized)) {
    const moveIn = dossier.calc?.move_in_total;
    if (moveIn) {
      const calcCard = buildMoveInCalcCard(dossier, moveIn, locale);
      const caveatSuffix =
        calcCard.caveats.length > 0 ? ` ${calcCard.caveats.join(" ")}` : "";
      return {
        kind: "calc",
        locale,
        dossier_version: dossier.version,
        field_keys: [],
        answered_field_keys: [],
        unknown_field_keys: [],
        withheld_field_keys: [],
        escalatable: false,
        offer_contact: false,
        answer_text: `${calcCard.display}.${caveatSuffix}`.trim(),
        cards: [calcCard],
        effects: [],
        zero_llm: true,
      };
    }
    // Inputs missing -> honestly escalatable
    return {
      kind: "out_of_registry",
      locale,
      dossier_version: dossier.version,
      field_keys: [],
      answered_field_keys: [],
      unknown_field_keys: [],
      withheld_field_keys: [],
      escalatable: true,
      offer_contact: false,
      answer_text: copy.mira.responses.fallback_honest,
      cards: [],
      effects: [{ kind: "question.offer", field_keys: [] }],
      zero_llm: true,
    };
  }

  // 2. If registry fields matched -> build cards per field and classify accurately
  if (matchedFieldKeys.length > 0) {
    const factCards = matchedFieldKeys.map((key) =>
      buildFactCard(dossier, key, locale),
    );
    const faqCards = findMatchingFaqs(dossier, matchedFieldKeys, normalized, locale);

    const answeredFieldKeys: string[] = [];
    const unknownFieldKeys: string[] = [];
    const withheldFieldKeys: string[] = [];

    for (const card of factCards) {
      if (card.state === "confirmed" || card.state === "excluded") {
        answeredFieldKeys.push(card.field_key);
      } else if (card.state === "unknown") {
        unknownFieldKeys.push(card.field_key);
      } else if (card.state === "withheld") {
        withheldFieldKeys.push(card.field_key);
      }
    }

    let kind: QuickMatchKind;
    if (matchedFieldKeys.length > 1) {
      kind = "compound";
    } else if (unknownFieldKeys.length === 1) {
      kind = "unknown_registry";
    } else {
      kind = "single_field";
    }

    const escalatable = unknownFieldKeys.length > 0;
    const offerContact = withheldFieldKeys.length > 0;

    const effects: QuickEffect[] = [];
    if (escalatable) {
      effects.push({ kind: "question.offer", field_keys: unknownFieldKeys });
    }
    if (offerContact) {
      effects.push({ kind: "lead.form", intent: "question" });
    }

    const answerLines = factCards.map((card) => renderCardSummary(card, locale));
    for (const faq of faqCards) {
      answerLines.push(faq.answer);
    }

    const cards: QuickCard[] = [...factCards, ...faqCards];

    return {
      kind,
      locale,
      dossier_version: dossier.version,
      field_keys: matchedFieldKeys,
      answered_field_keys: answeredFieldKeys,
      unknown_field_keys: unknownFieldKeys,
      withheld_field_keys: withheldFieldKeys,
      escalatable,
      offer_contact: offerContact,
      answer_text: answerLines.join(" "),
      cards,
      effects,
      zero_llm: true,
    };
  }

  // 3. Out-of-registry fallback (honest + escalation option, check published FAQ exact match)
  const faqCards = findMatchingFaqs(dossier, [], normalized, locale);
  if (faqCards.length > 0) {
    return {
      kind: "out_of_registry",
      locale,
      dossier_version: dossier.version,
      field_keys: [],
      answered_field_keys: [],
      unknown_field_keys: [],
      withheld_field_keys: [],
      escalatable: true,
      offer_contact: false,
      answer_text: faqCards.map((f) => f.answer).join(" "),
      cards: faqCards,
      effects: [{ kind: "question.offer", field_keys: [] }],
      zero_llm: true,
    };
  }

  return {
    kind: "out_of_registry",
    locale,
    dossier_version: dossier.version,
    field_keys: [],
    answered_field_keys: [],
    unknown_field_keys: [],
    withheld_field_keys: [],
    escalatable: true,
    offer_contact: false,
    answer_text: copy.mira.responses.fallback_honest,
    cards: [],
    effects: [{ kind: "question.offer", field_keys: [] }],
    zero_llm: true,
  };
}
