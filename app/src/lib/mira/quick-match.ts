import { isRedundantCaveatBadge, joinCaveats } from "@/lib/listings/caveats";
import {
  formatDossierFactDisplay,
  pickI18nText,
  resolveFactCaveats,
} from "@/lib/turn/renderer";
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
  readonly fieldKey: string;
  readonly sort: number;
  readonly tokens: readonly string[];
  readonly charLength: number;
}

interface TokenizedText {
  readonly normalized: string;
  readonly tokens: readonly string[];
  readonly starts: readonly number[];
  readonly ends: readonly number[];
}

interface SpanMatch {
  fieldKey: string;
  sort: number;
  start: number;
  end: number;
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

const PHOTO_INTENT_TOKEN_SET = new Set([
  "anh",
  "hinh",
  "photo",
  "picture",
  "image",
]);

function buildTokenPhraseIndex(
  phrases: readonly string[],
): ReadonlyMap<string, readonly (readonly string[])[]> {
  const byFirst = new Map<string, Array<readonly string[]>>();
  for (const phrase of phrases) {
    const tokens = phrase.split(" ");
    const first = tokens[0];
    if (!first) continue;
    let bucket = byFirst.get(first);
    if (!bucket) {
      bucket = [];
      byFirst.set(first, bucket);
    }
    bucket.push(tokens);
  }
  return byFirst;
}

const MOVE_IN_INDEX = buildTokenPhraseIndex(MOVE_IN_TOTAL_PHRASES);
const TOUR_JUMP_INDEX = buildTokenPhraseIndex(TOUR_JUMP_PREFIXES);

function tokenizeNormalized(normalized: string): TokenizedText {
  if (!normalized) {
    return { normalized: "", tokens: [], starts: [], ends: [] };
  }
  const tokens: string[] = [];
  const starts: number[] = [];
  const ends: number[] = [];
  let start = 0;
  const len = normalized.length;
  while (start < len) {
    let end = normalized.indexOf(" ", start);
    if (end === -1) end = len;
    tokens.push(normalized.slice(start, end));
    starts.push(start);
    ends.push(end);
    start = end + 1;
  }
  return { normalized, tokens, starts, ends };
}

function hasIndexedPhrase(
  tokens: readonly string[],
  index: ReadonlyMap<string, readonly (readonly string[])[]>,
): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    const candidates = index.get(tokens[i]!);
    if (!candidates) continue;
    for (const phrase of candidates) {
      if (i + phrase.length > tokens.length) continue;
      let matched = true;
      for (let j = 1; j < phrase.length; j += 1) {
        if (tokens[i + j] !== phrase[j]) {
          matched = false;
          break;
        }
      }
      if (matched) return true;
    }
  }
  return false;
}

function hasBoundaryMatch(haystack: string, needle: string): boolean {
  if (!haystack || !needle) return false;
  let fromIndex = 0;
  while (fromIndex <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, fromIndex);
    if (idx === -1) return false;
    const beforeOk = idx === 0 || haystack[idx - 1] === " ";
    const end = idx + needle.length;
    const afterOk = end === haystack.length || haystack[end] === " ";
    if (beforeOk && afterOk) return true;
    fromIndex = idx + 1;
  }
  return false;
}

type FieldPhraseIndex = ReadonlyMap<string, readonly CompiledPhrase[]>;

function compilePhraseIndex(fields: readonly FieldDefinition[]): FieldPhraseIndex {
  const seen = new Set<string>();
  const compiled: CompiledPhrase[] = [];

  for (const field of fields) {
    for (const raw of field.detect_vi) {
      const normalized = normalizeForMatching(raw);
      if (!normalized) continue;
      const dedupe = `${field.key}\0${normalized}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      compiled.push({
        fieldKey: field.key,
        sort: field.sort,
        tokens: normalized.split(" "),
        charLength: normalized.length,
      });
    }
    for (const raw of field.detect_en) {
      const normalized = normalizeForMatching(raw);
      if (!normalized) continue;
      const dedupe = `${field.key}\0${normalized}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      compiled.push({
        fieldKey: field.key,
        sort: field.sort,
        tokens: normalized.split(" "),
        charLength: normalized.length,
      });
    }
  }

  // Sort longest phrases first within each first-token bucket for deterministic resolution
  compiled.sort(
    (a, b) =>
      b.charLength - a.charLength ||
      b.tokens.length - a.tokens.length ||
      a.sort - b.sort,
  );

  const byFirst = new Map<string, CompiledPhrase[]>();
  for (const phrase of compiled) {
    const first = phrase.tokens[0];
    if (!first) continue;
    let bucket = byFirst.get(first);
    if (!bucket) {
      bucket = [];
      byFirst.set(first, bucket);
    }
    bucket.push(phrase);
  }
  return byFirst;
}

const DEFAULT_PHRASE_INDEX: FieldPhraseIndex = compilePhraseIndex(getFieldRegistry());
const customPhraseIndexCache = new WeakMap<readonly FieldDefinition[], FieldPhraseIndex>();

function getPhraseIndex(fields?: readonly FieldDefinition[]): FieldPhraseIndex {
  if (!fields) return DEFAULT_PHRASE_INDEX;
  let cached = customPhraseIndexCache.get(fields);
  if (!cached) {
    cached = compilePhraseIndex(fields);
    customPhraseIndexCache.set(fields, cached);
  }
  return cached;
}

function detectFieldKeysTokenized(
  tokenized: TokenizedText,
  fields?: readonly FieldDefinition[],
): string[] {
  const { tokens, starts, ends } = tokenized;
  if (tokens.length === 0) return [];

  const index = getPhraseIndex(fields);
  const rawMatches: SpanMatch[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const candidates = index.get(tokens[i]!);
    if (!candidates) continue;
    for (const phrase of candidates) {
      const len = phrase.tokens.length;
      if (i + len > tokens.length) continue;
      let matched = true;
      for (let j = 1; j < len; j += 1) {
        if (tokens[i + j] !== phrase.tokens[j]) {
          matched = false;
          break;
        }
      }
      if (matched) {
        rawMatches.push({
          fieldKey: phrase.fieldKey,
          sort: phrase.sort,
          start: starts[i]!,
          end: ends[i + len - 1]!,
        });
      }
    }
  }

  if (rawMatches.length === 0) return [];

  // Prefer longer spans; drop shorter matches strictly contained in a longer match from another field
  rawMatches.sort(
    (a, b) =>
      b.end - b.start - (a.end - a.start) || a.start - b.start || a.sort - b.sort,
  );

  const kept: SpanMatch[] = [];
  for (const candidate of rawMatches) {
    let subsumed = false;
    for (const existing of kept) {
      if (
        existing.fieldKey !== candidate.fieldKey &&
        existing.start <= candidate.start &&
        existing.end >= candidate.end
      ) {
        subsumed = true;
        break;
      }
    }
    if (!subsumed) kept.push(candidate);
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
  return detectFieldKeysTokenized(tokenizeNormalized(normalizeForMatching(text)), fields);
}

interface DossierMatchIndex {
  readonly views: ReadonlyArray<{
    readonly id: string;
    readonly label: { readonly vi: string; readonly en: string };
    readonly normVi: string;
    readonly normEn: string;
  }>;
  readonly photos: ReadonlyArray<{
    readonly photo_id: string;
    readonly view_id: string | null;
    readonly media_key: string;
    readonly short_description?: string;
    readonly short_description_vi?: string;
    readonly normEn: string;
    readonly normVi: string;
  }>;
  readonly faqs: ReadonlyArray<{
    readonly id: string;
    readonly field_key: string | null;
    readonly question: { readonly vi: string; readonly en: string };
    readonly answer: { readonly vi: string; readonly en: string };
    readonly answered_at: string;
    readonly normVi: string;
    readonly normEn: string;
  }>;
}

const dossierIndexCache = new WeakMap<ListingDossierV1, DossierMatchIndex>();

function getDossierMatchIndex(dossier: ListingDossierV1): DossierMatchIndex {
  let cached = dossierIndexCache.get(dossier);
  if (cached) return cached;

  const views = dossier.tour.views.map((view) => ({
    id: view.id,
    label: view.label,
    normVi: normalizeForMatching(view.label.vi),
    normEn: normalizeForMatching(view.label.en),
  }));

  const photos: DossierMatchIndex["photos"][number][] = [];
  for (const item of dossier.media) {
    if (item.media_category !== "Photo" || !item.photo_id) continue;
    photos.push({
      photo_id: item.photo_id,
      view_id: item.view_id ?? null,
      media_key: item.media_key,
      short_description: item.short_description,
      short_description_vi: item.short_description_vi,
      normEn: item.short_description ? normalizeForMatching(item.short_description) : "",
      normVi: item.short_description_vi ? normalizeForMatching(item.short_description_vi) : "",
    });
  }

  const faqs = Array.isArray(dossier.faq)
    ? dossier.faq.map((faq) => ({
        id: faq.id,
        field_key: faq.field_key ?? null,
        question: faq.question,
        answer: faq.answer,
        answered_at: faq.answered_at,
        normVi: normalizeForMatching(faq.question.vi),
        normEn: normalizeForMatching(faq.question.en),
      }))
    : [];

  cached = { views, photos, faqs };
  dossierIndexCache.set(dossier, cached);
  return cached;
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
    const display = formatDossierFactDisplay(fieldKey, entry, locale);
    const caveats = resolveFactCaveats(dossier, fieldKey, entry, locale);
    if (fieldKey === "living_area" && dossier.caveats?.dimensions) {
      const dimCaveat = pickI18nText(dossier.caveats.dimensions, locale)?.trim();
      if (dimCaveat && !caveats.includes(dimCaveat)) {
        caveats.push(dimCaveat);
      }
    }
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
  index: DossierMatchIndex,
  fieldKeys: readonly string[],
  normalizedQuestion: string,
  locale: Locale,
): QuickFaqCard[] {
  if (index.faqs.length === 0) return [];
  const keySet = fieldKeys.length > 0 ? new Set(fieldKeys) : null;
  const results: QuickFaqCard[] = [];

  for (const faq of index.faqs) {
    const matchedByField = Boolean(faq.field_key && keySet?.has(faq.field_key));
    const matchedByText =
      normalizedQuestion.length >= 6 &&
      (normalizedQuestion === faq.normVi || normalizedQuestion === faq.normEn);

    if (matchedByField || matchedByText) {
      results.push({
        kind: "faq.card",
        faq_id: faq.id,
        field_key: faq.field_key,
        question: faq.question[locale] || faq.question.vi,
        answer: faq.answer[locale] || faq.answer.vi,
        answered_at: faq.answered_at,
      });
    }
  }
  return results;
}

function matchTourOrPhotoCommand(
  index: DossierMatchIndex,
  tokenized: TokenizedText,
  locale: Locale,
): QuickEffect | null {
  const { normalized, tokens } = tokenized;
  if (!normalized) return null;

  const hasPhotoIntent = tokens.some((tok) => PHOTO_INTENT_TOKEN_SET.has(tok));

  // Check photos first if photo intent is explicitly stated
  if (hasPhotoIntent) {
    for (const item of index.photos) {
      if (
        (item.normEn && hasBoundaryMatch(normalized, item.normEn)) ||
        (item.normVi && hasBoundaryMatch(normalized, item.normVi))
      ) {
        return {
          kind: "tour.command",
          cmd: "open_photo",
          photo_id: item.photo_id,
          view_id: item.view_id,
          label:
            locale === "vi"
              ? item.short_description_vi || item.short_description || item.media_key
              : item.short_description || item.short_description_vi || item.media_key,
        };
      }
    }
  }

  const hasJumpIntent = hasIndexedPhrase(tokens, TOUR_JUMP_INDEX);

  // Check views (exact match OR explicit jump/view intent + view label)
  for (const view of index.views) {
    const exactMatch = normalized === view.normVi || normalized === view.normEn;
    const intentMatch =
      hasJumpIntent &&
      ((view.normVi.length > 0 && hasBoundaryMatch(normalized, view.normVi)) ||
        (view.normEn.length > 0 && hasBoundaryMatch(normalized, view.normEn)));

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
    pickI18nText(calc.display, locale) ??
    `${calc.value.toLocaleString(locale === "vi" ? "vi-VN" : "en-US")} ${calc.currency}`;
  const caveats = resolveFactCaveats(dossier, null, { note_ref: calc.note_ref }, locale);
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
  const caveatText = card.caveats.length > 0 ? joinCaveats(card.caveats) : "";

  if (card.state === "confirmed") {
    const base = `${card.label}: ${card.display ?? ""}`;
    return caveatText ? `${base} (${caveatText})` : base;
  }

  if (card.state === "excluded") {
    const display = card.display ?? "";
    if (caveatText && display && isRedundantCaveatBadge(display, card.caveats[0]!)) {
      return `${copy.mira.responses.excluded_prefix} — ${card.label}: ${caveatText}`;
    }
    const base = `${copy.mira.responses.excluded_prefix} — ${card.label}: ${display}`;
    return caveatText ? `${base}. ${caveatText}` : base;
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
  const tokenized = tokenizeNormalized(normalizeForMatching(text));
  const { normalized, tokens } = tokenized;
  const dossierIndex = getDossierMatchIndex(dossier);

  // 0. Check explicit room/photo tour navigation commands first so requests like
  // "Open master bedroom photo" or "Xem phòng ngủ Master" route to tour commands
  // instead of being mistaken for bedroom count questions.
  const tourEffect = matchTourOrPhotoCommand(dossierIndex, tokenized, locale);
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

  const matchedFieldKeys = detectFieldKeysTokenized(tokenized, options.fields);

  // 1. Check derived move-in subtotal when explicitly asked and no multi-field query overrides it
  if (matchedFieldKeys.length === 0 && hasIndexedPhrase(tokens, MOVE_IN_INDEX)) {
    const moveIn = dossier.calc?.move_in_total;
    if (moveIn) {
      const calcCard = buildMoveInCalcCard(dossier, moveIn, locale);
      const caveatSuffix =
        calcCard.caveats.length > 0 ? ` ${joinCaveats(calcCard.caveats)}` : "";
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
    const faqCards = findMatchingFaqs(dossierIndex, matchedFieldKeys, normalized, locale);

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

    const kind: QuickMatchKind =
      matchedFieldKeys.length > 1
        ? "compound"
        : unknownFieldKeys.length === 1
          ? "unknown_registry"
          : "single_field";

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
  const faqCards = findMatchingFaqs(dossierIndex, [], normalized, locale);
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
