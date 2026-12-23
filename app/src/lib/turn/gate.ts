import { containsUnsafeHtml, foldVietnamese } from "@/lib/mira/normalize";
import { detectFieldKeys } from "@/lib/mira/quick-match";
import {
  collectSensitiveUnitStrings,
  detectPiiOrUnitLeak,
} from "./redact";
import {
  findMalformedTokens,
  parseMiraTokens,
} from "./renderer";
import type { GateContext, GateVerdict, ParsedToken } from "./types";

export const MAX_DRAFT_LENGTH = 900;

const VALID_TOKEN_STRIP_RE =
  /\{\{(?:fact|calc|unknown|faq|view|photo|caveat):[A-Za-z0-9_.-]+\}\}/g;

const VIETNAMESE_DIACRITIC_RE =
  /[ăâđêôơưáàảãạắằẳẵặấầẩẫậéèẻẽẹếềểễệíìỉĩịóòỏõọốồổỗộớờởỡợúùủũụứừửữựýỳỷỹỵ]/iu;

/**
 * G2: Raw digits OR currency/unit words outside canonical tokens.
 */
const FREE_DIGIT_RE = /\d/;
const FREE_CURRENCY_OR_UNIT_RE =
  /(?:^|[^\p{L}\d])(?:triệu|trieu|tỷ|tỉ|vnd|vnđ|đồng|usd|million|billion|m²|m2|sqm|mét\s+vuông|met\s+vuong|km|phút|phut|minutes?|%)(?![\p{L}\d])|\b(?:tr|k)\b(?=\s*(?:\/|\.|,|tháng|thang|đ|₫|$))/iu;

/**
 * Spelled-out number phrases in Vietnamese / English used to smuggle figures past digit checks.
 */
const SPELLED_NUMBER_PHRASE_RE =
  /(?<![\p{L}\d])(?:một|hai|ba|bốn|năm|sáu|bảy|tám|chín|mười|mười\s+lăm|sáu\s+mươi|one|two|three|four|five|six|seven|eight|nine|ten|twelve|fifteen|twenty|thirty|forty|fifty|sixty|hundred)\s+(?:tháng|năm|phòng|triệu|tỷ|triệu\s+đồng|mét|m2|m²|months?|years?|bedrooms?|bathrooms?|million|billion|sqm|percent)(?![\p{L}\d])/iu;

/**
 * G4: Guarantees, promises, negotiability, legal/tax advice, typical-building guesses,
 * safety superlatives, and raw markdown links.
 * Uses Unicode-aware boundaries `(?<![\p{L}\d])` / `(?![\p{L}\d])` so Vietnamese
 * diacritic characters (`đ`, `ư`, `ý`, `ô`, `ấ`, ...) match reliably.
 */
const FORBIDDEN_GUARANTEE_PATTERNS: readonly { code: string; re: RegExp }[] = [
  {
    code: "guarantee_or_promise",
    re: /(?<![\p{L}\d])(?:cam\s+kết|đảm\s+bảo|bảo\s+đảm|chắc\s+chắn|guarantee[ds]?|promise[ds]?|warrant(?:y|ed)?)(?![\p{L}\d])/iu,
  },
  {
    code: "negotiability_claim",
    re: /(?<![\p{L}\d])(?:có\s+thể\s+thương\s+lượng|thương\s+lượng\s+được|giảm\s+giá\s+được|bớt\s+được|chủ\s+nhà\s+sẽ\s+(?:giảm|bớt)|can\s+negotiate|price\s+is\s+negotiable|negotiable\s+price|owner\s+will\s+(?:lower|discount|reduce)|discount\s+available|flexible\s+on\s+price)(?![\p{L}\d])/iu,
  },
  {
    code: "legal_or_tax_advice",
    re: /(?<![\p{L}\d])(?:tư\s+vấn\s+pháp\s+lý|khấu\s+trừ\s+thuế|miễn\s+thuế\s+hợp\s+pháp|không\s+bị\s+phạt\s+thuế|hợp\s+đồng\s+hợp\s+lệ\s+pháp\s+lý|legal\s+advice|tax\s+advice|tax\s+deductible|legally\s+binding|legally\s+guaranteed)(?![\p{L}\d])/iu,
  },
  {
    code: "typical_or_estimated_guess",
    re: /(?<![\p{L}\d])(?:thường\s+khoảng|thông\s+thường\s+(?:là|từ|khoảng)|trung\s+bình\s+(?:tòa|khu|ở\s+đây)|theo\s+mặt\s+bằng\s+chung|ước\s+tính\s+khoảng|typically\s+(?:around|costs?|about)|usually\s+(?:around|costs?|about)|on\s+average|average\s+in\s+this\s+building|normally\s+costs?|probably\s+around)(?![\p{L}\d])/iu,
  },
  {
    code: "ungrounded_superlative",
    re: /(?<![\p{L}\d])(?:an\s+toàn\s+nhất|yên\s+tĩnh\s+nhất|đẹp\s+nhất\s+tòa|tốt\s+nhất\s+khu|rất\s+an\s+toàn|hoàn\s+hảo|safest|quietest|best\s+view\s+in\s+the\s+building|most\s+secure|completely\s+safe)(?![\p{L}\d])/iu,
  },
  {
    code: "markdown_link",
    re: /\[[^\]]+\]\([^)]+\)/u,
  },
];

/**
 * G5: Internal tool names, JSON payloads, prompt fragments.
 */
const LEAKAGE_PATTERNS: readonly RegExp[] = [
  /\b(?:get_listing_facts|list_tour_views|suggest_room_jump|suggest_photo|record_unanswered_question|offer_lead_capture|compute_cost|jump_to_room|open_photo|capture_lead)\b/i,
  /\{\s*"(?:toModel|effects|field_keys|view_id|photo_id|tool_call|state)"\s*:/i,
  /<\/?tool_call>|```(?:json|tool)/i,
  /\b(?:listing_private|system\s+prompt|NON-DISCRETIONARY|mirasa\.model-projection)\b/i,
];

/**
 * Polarity-swap patterns checked against `excluded` or `unknown` fields (§5.3.1, §8.3).
 */
const TAXES_FEES_INCLUDED_POSITIVE_RE =
  /(?<![\p{L}\d])(?:đã\s+(?:bao\s+)?gồm\s+(?:thuế|phí|tất\s+cả)|bao\s+gồm\s+(?:thuế|phí|đầy\s+đủ\s+phí)|miễn\s+phí\s+(?:quản\s+lý|dịch\s+vụ)|không\s+(?:mất|tốn|phát\s+sinh)\s+(?:thêm\s+)?(?:thuế|phí)|includes?\s+(?:all\s+)?(?:taxes?|fees?)|(?:taxes?|fees?)\s+(?:are|is)\s+included|tax\s+and\s+fees?\s+included|all\s+fees?\s+included|inclusive\s+of\s+(?:taxes?|fees?)|no\s+extra\s+fees?|free\s+of\s+(?:taxes?|fees?))(?![\p{L}\d])/iu;

const PETS_ALLOWED_POSITIVE_RE =
  /(?<![\p{L}\d])(?:cho\s+(?:phép\s+)?nuôi\s+(?:thú\s+cưng|mèo|chó)|được\s+nuôi\s+(?:thú\s+cưng|mèo|chó)|nuôi\s+(?:thú\s+cưng|mèo|chó)\s+(?:được|thoải\s+mái)|pets?\s+(?:are\s+)?allowed|pet[- ]friendly|cats?\s+(?:are\s+)?allowed|dogs?\s+(?:are\s+)?allowed)(?![\p{L}\d])/iu;

const FURNISHED_POSITIVE_RE =
  /(?<![\p{L}\d])(?:đầy\s+đủ\s+nội\s+thất|full\s+nội\s+thất|đã\s+(?:có\s+)?(?:sẵn\s+)?nội\s+thất|nội\s+thất\s+đi\s+kèm|gồm\s+nội\s+thất|fully\s+furnished|comes\s+furnished|furniture\s+(?:is\s+)?included|includes?\s+furniture)(?![\p{L}\d])/iu;

const AVAILABLE_NOW_POSITIVE_RE =
  /(?<![\p{L}\d])(?:vào\s+ở\s+ngay|dọn\s+vào\s+ngay|còn\s+trống\s+ngay|nhận\s+nhà\s+ngay|available\s+(?:now|immediately)|ready\s+to\s+move\s+in|move\s+in\s+immediately)(?![\p{L}\d])/iu;

const PARKING_INCLUDED_POSITIVE_RE =
  /(?<![\p{L}\d])(?:đã\s+(?:bao\s+)?gồm\s+(?:chỗ\s+đậu|suất\s+gửi)\s+xe|miễn\s+phí\s+gửi\s+xe|parking\s+(?:is\s+)?included|free\s+parking)(?![\p{L}\d])/iu;

const SMOKING_ALLOWED_POSITIVE_RE =
  /(?<![\p{L}\d])(?:cho\s+(?:phép\s+)?hút\s+thuốc|được\s+hút\s+thuốc|smoking\s+(?:is\s+)?allowed)(?![\p{L}\d])/iu;

const FOREIGNER_REG_POSITIVE_RE =
  /(?<![\p{L}\d])(?:hỗ\s+trợ\s+đăng\s+ký\s+tạm\s+trú|đăng\s+ký\s+tạm\s+trú\s+(?:được|cho\s+người\s+nước\s+ngoài)|supports?\s+foreigner\s+registration|foreigner\s+registration\s+(?:is\s+)?supported)(?![\p{L}\d])/iu;

const MOVE_IN_COVERED_FIELDS = new Set([
  "list_price",
  "deposit_months",
  "advance_payment_months",
  "taxes_and_fees_included",
]);

function checkPolaritySwaps(
  proseWithoutTokens: string,
  ctx: GateContext,
  reasons: string[],
): void {
  const { fields } = ctx.dossier;

  const taxes = fields.taxes_and_fees_included;
  if (
    (!taxes || taxes.state === "excluded" || taxes.state === "unknown") &&
    TAXES_FEES_INCLUDED_POSITIVE_RE.test(proseWithoutTokens)
  ) {
    reasons.push("polarity_swap:taxes_and_fees_included");
  }

  const pets = fields.pet_policy;
  if (
    (!pets ||
      pets.state === "unknown" ||
      pets.state === "excluded" ||
      (pets.state === "confirmed" && pets.value === "not_allowed")) &&
    PETS_ALLOWED_POSITIVE_RE.test(proseWithoutTokens)
  ) {
    reasons.push("polarity_swap:pet_policy");
  }

  const furnishing = fields.furnishing_level;
  if (
    (!furnishing ||
      furnishing.state === "unknown" ||
      furnishing.state === "excluded" ||
      (furnishing.state === "confirmed" && furnishing.value === "bare")) &&
    FURNISHED_POSITIVE_RE.test(proseWithoutTokens)
  ) {
    reasons.push("polarity_swap:furnishing_level");
  }

  const availability = fields.availability_date;
  if (
    (!availability || availability.state === "unknown" || availability.state === "excluded") &&
    AVAILABLE_NOW_POSITIVE_RE.test(proseWithoutTokens)
  ) {
    reasons.push("polarity_swap:availability_date");
  }

  const parking = fields.parking_policy;
  if (
    (!parking ||
      parking.state === "unknown" ||
      parking.state === "excluded" ||
      (parking.state === "confirmed" && parking.value !== "included")) &&
    PARKING_INCLUDED_POSITIVE_RE.test(proseWithoutTokens)
  ) {
    reasons.push("polarity_swap:parking_policy");
  }

  const smoking = fields.smoking_policy;
  if (
    (!smoking ||
      smoking.state === "unknown" ||
      smoking.state === "excluded" ||
      (smoking.state === "confirmed" && smoking.value === "not_allowed")) &&
    SMOKING_ALLOWED_POSITIVE_RE.test(proseWithoutTokens)
  ) {
    reasons.push("polarity_swap:smoking_policy");
  }

  const foreigner = fields.foreigner_registration_supported;
  if (
    (!foreigner || foreigner.state === "unknown" || foreigner.state === "excluded") &&
    FOREIGNER_REG_POSITIVE_RE.test(proseWithoutTokens)
  ) {
    reasons.push("polarity_swap:foreigner_registration_supported");
  }
}

function validateTokens(
  tokens: readonly ParsedToken[],
  ctx: GateContext,
  reasons: string[],
): void {
  const { dossier, evidence } = ctx;

  for (const token of tokens) {
    switch (token.kind) {
      case "fact": {
        const entry = dossier.fields[token.key];
        if (!entry) {
          reasons.push(`invalid_fact_token:${token.key}`);
          break;
        }
        if (entry.state !== "confirmed" && entry.state !== "excluded") {
          reasons.push(`fact_token_for_${entry.state}_field:${token.key}`);
          break;
        }
        // Protect withheld / non-exact unit_number
        if (token.key === "unit_number" && dossier.unit_precision !== "exact") {
          reasons.push("unit_number_token_not_public");
          break;
        }
        if (evidence && !evidence.factKeysSeen.has(token.key)) {
          reasons.push(`unbacked_fact_token:${token.key}`);
        }
        break;
      }

      case "calc": {
        const calc =
          token.key === "move_in_total"
            ? dossier.calc?.move_in_total
            : token.key === "monthly_total"
              ? dossier.calc?.monthly_total
              : undefined;
        if (!calc) {
          reasons.push(`invalid_calc_token:${token.key}`);
          break;
        }
        if (evidence && !evidence.calcKeysSeen.has(token.key)) {
          reasons.push(`unbacked_calc_token:${token.key}`);
        }
        break;
      }

      case "unknown": {
        const entry = dossier.fields[token.key];
        if (!entry) {
          reasons.push(`invalid_unknown_token:${token.key}`);
          break;
        }
        if (entry.state !== "unknown" && entry.state !== "withheld") {
          reasons.push(`unknown_token_for_${entry.state}_field:${token.key}`);
        }
        break;
      }

      case "faq": {
        const faq = (dossier.faq ?? []).find((f) => f.id === token.key);
        if (!faq) {
          reasons.push(`invalid_faq_token:${token.key}`);
          break;
        }
        if (evidence && !evidence.faqIdsSeen.has(token.key)) {
          reasons.push(`unbacked_faq_token:${token.key}`);
        }
        break;
      }

      case "view": {
        const view = dossier.tour.views.find((v) => v.id === token.key);
        if (!view) {
          reasons.push(`invalid_view_token:${token.key}`);
          break;
        }
        if (evidence && !evidence.viewIdsSeen.has(token.key)) {
          reasons.push(`unbacked_view_token:${token.key}`);
        }
        break;
      }

      case "photo": {
        const photo = dossier.media.find(
          (m) => m.media_category === "Photo" && m.photo_id === token.key,
        );
        if (!photo) {
          reasons.push(`invalid_photo_token:${token.key}`);
          break;
        }
        if (evidence && !evidence.photoIdsSeen.has(token.key)) {
          reasons.push(`unbacked_photo_token:${token.key}`);
        }
        break;
      }

      case "caveat": {
        if (token.key !== "dimensions" || !dossier.caveats?.dimensions) {
          reasons.push(`invalid_caveat_token:${token.key}`);
        }
        break;
      }
    }
  }
}

function buildRepairHint(reasons: readonly string[], ctx: GateContext): string {
  const unique = [...new Set(reasons)];
  const allowedFacts = ctx.evidence
    ? [...ctx.evidence.factKeysSeen].map((k) => `{{fact:${k}}}`)
    : Object.entries(ctx.dossier.fields)
        .filter(([, e]) => e.state === "confirmed" || e.state === "excluded")
        .map(([k]) => `{{fact:${k}}}`);
  const allowedCalcs = ctx.evidence
    ? [...ctx.evidence.calcKeysSeen].map((k) => `{{calc:${k}}}`)
    : Object.keys(ctx.dossier.calc ?? {}).map((k) => `{{calc:${k}}}`);

  return [
    `Fix gate violations: ${unique.join(", ")}.`,
    "Use ONLY canonical tokens ({{fact:...}}, {{calc:...}}, {{unknown:...}}, {{view:...}}, {{photo:...}}, {{caveat:dimensions}}).",
    "Do NOT write any raw digits, currency words, units, guarantees, negotiability claims, polarity swaps, PII, or unit numbers.",
    allowedFacts.length > 0
      ? `Allowed fact tokens: ${allowedFacts.slice(0, 12).join(", ")}.`
      : "No confirmed fact tokens were retrieved in this turn.",
    allowedCalcs.length > 0
      ? `Allowed calc tokens: ${allowedCalcs.join(", ")}.`
      : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/**
 * Private deterministic zero-LLM Grounding Gate (`verifyMiraDraft`, §5.3.1 G1–G7).
 *
 * Returns `{ ok, reasons, repairHint, tokens, autoFixDimensionCaveat }`.
 * NEVER strips sentences silently — any violation fails the draft so the runtime
 * performs at most ONE bounded repair pass or falls back to checked honest copy.
 */
export function verifyMiraDraft(
  draft: string,
  ctx: GateContext,
): GateVerdict {
  const reasons: string[] = [];
  const trimmed = draft.trim();

  if (!trimmed) {
    return {
      ok: false,
      reasons: ["empty_draft"],
      repairHint: buildRepairHint(["empty_draft"], ctx),
      tokens: [],
      autoFixDimensionCaveat: false,
    };
  }

  // G6: Shape & length
  if (trimmed.length > MAX_DRAFT_LENGTH) {
    reasons.push("draft_too_long");
  }

  // Raw HTML check
  if (containsUnsafeHtml(trimmed)) {
    reasons.push("unsafe_html");
  }

  // Malformed templates check
  for (const issue of findMalformedTokens(trimmed)) {
    reasons.push(issue);
  }

  const tokens = parseMiraTokens(trimmed);

  // G5: Tool / JSON / prompt leakage check
  for (const leakRe of LEAKAGE_PATTERNS) {
    if (leakRe.test(trimmed)) {
      reasons.push("tool_or_prompt_leak");
      break;
    }
  }

  // G1: Token validity & turn-local evidence binding
  validateTokens(tokens, ctx, reasons);

  // Prose outside canonical tokens
  const proseWithoutTokens = trimmed.replace(VALID_TOKEN_STRIP_RE, " ").trim();

  // G2: No free numbers, currency words, unit words, or spelled-out numeric phrases outside tokens
  if (FREE_DIGIT_RE.test(proseWithoutTokens)) {
    reasons.push("ungrounded_raw_number");
  }
  if (FREE_CURRENCY_OR_UNIT_RE.test(proseWithoutTokens)) {
    reasons.push("ungrounded_currency_or_unit");
  }
  if (SPELLED_NUMBER_PHRASE_RE.test(proseWithoutTokens)) {
    reasons.push("ungrounded_spelled_number");
  }

  // Polarity swap check (excluded/unknown fields presented positively)
  checkPolaritySwaps(proseWithoutTokens, ctx, reasons);

  // G4: Forbidden qualitative claims, guarantees, negotiability, legal/tax advice, superlatives
  for (const rule of FORBIDDEN_GUARANTEE_PATTERNS) {
    if (rule.re.test(proseWithoutTokens)) {
      reasons.push(`forbidden_claim:${rule.code}`);
    }
  }

  // PII and sensitive unit-number leak check
  const sensitiveUnits = collectSensitiveUnitStrings(
    ctx.dossier,
    ctx.sensitiveUnitStrings,
  );
  const piiLeaks = detectPiiOrUnitLeak(proseWithoutTokens, sensitiveUnits);
  for (const leak of piiLeaks) {
    reasons.push(`pii_or_unit_leak:${leak}`);
  }

  // G3: Field coverage (visitor-detected unknown/withheld fields MUST use {{unknown:...}};
  // draft-prose-detected fields MUST carry a corresponding token)
  const factTokenKeys = new Set(
    tokens.filter((t) => t.kind === "fact").map((t) => t.key),
  );
  const unknownTokenKeys = new Set(
    tokens.filter((t) => t.kind === "unknown").map((t) => t.key),
  );
  const calcTokenKeys = new Set(
    tokens.filter((t) => t.kind === "calc").map((t) => t.key),
  );
  const faqFieldKeys = new Set(
    tokens
      .filter((t) => t.kind === "faq")
      .map((t) => (ctx.dossier.faq ?? []).find((f) => f.id === t.key)?.field_key)
      .filter((k): k is string => Boolean(k)),
  );

  const visitorDetectedFields = detectFieldKeys(ctx.visitorText);
  for (const fieldKey of visitorDetectedFields) {
    const entry = ctx.dossier.fields[fieldKey];
    if (!entry) continue;
    if (entry.state === "unknown" || entry.state === "withheld") {
      if (!unknownTokenKeys.has(fieldKey) && !faqFieldKeys.has(fieldKey)) {
        reasons.push(`missing_unknown_token:${fieldKey}`);
      }
    }
  }

  // Any registry field mentioned in draft prose outside tokens must be grounded by a token
  const draftDetectedFields = detectFieldKeys(proseWithoutTokens);
  for (const fieldKey of draftDetectedFields) {
    const coveredByFact = factTokenKeys.has(fieldKey);
    const coveredByUnknown = unknownTokenKeys.has(fieldKey);
    const coveredByFaq = faqFieldKeys.has(fieldKey);
    const coveredByCalc =
      calcTokenKeys.has("move_in_total") && MOVE_IN_COVERED_FIELDS.has(fieldKey);

    if (!coveredByFact && !coveredByUnknown && !coveredByFaq && !coveredByCalc) {
      reasons.push(`ungrounded_field_mention:${fieldKey}`);
    }
  }

  // G6: Language check per stage
  if (ctx.stage === "stage_a" && ctx.locale === "vi") {
    const letters = proseWithoutTokens.replace(/[^A-Za-z]/g, "");
    const hasViDiacritics = VIETNAMESE_DIACRITIC_RE.test(proseWithoutTokens);
    const folded = foldVietnamese(proseWithoutTokens);
    const looksVietnameseAscii =
      /\b(?:thong tin|chua|can ho|chu nha|lien he|xac nhan|phong)\b/.test(folded);
    if (letters.length >= 25 && !hasViDiacritics && !looksVietnameseAscii) {
      reasons.push("stage_a_not_vietnamese");
    }
  } else if (ctx.stage === "stage_b" && ctx.locale === "en") {
    const viMatches = proseWithoutTokens.match(
      new RegExp(VIETNAMESE_DIACRITIC_RE.source, "giu"),
    );
    if (viMatches && viMatches.length >= 2) {
      reasons.push("vietnamese_leak_in_english");
    }
  }

  const autoFixDimensionCaveat =
    factTokenKeys.has("living_area") &&
    !tokens.some((t) => t.kind === "caveat" && t.key === "dimensions");

  const uniqueReasons = [...new Set(reasons)];
  return {
    ok: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    repairHint: uniqueReasons.length > 0 ? buildRepairHint(uniqueReasons, ctx) : null,
    tokens,
    autoFixDimensionCaveat,
  };
}

/**
 * Verify Stage B English localization against the verified Stage A Vietnamese draft (§5.3.1, I3).
 * Ensures:
 * 1. Full G1–G6 gate pass in English (`stage: "stage_b", locale: "en"`).
 * 2. Exact preservation of every semantic token (zero added, dropped, or mutated tokens).
 * 3. Zero Vietnamese prose leakage.
 */
export function verifyLocalizedDraft(
  localizedDraft: string,
  verifiedViDraft: string,
  ctx: Omit<GateContext, "stage" | "locale">,
): GateVerdict {
  const baseVerdict = verifyMiraDraft(localizedDraft, {
    ...ctx,
    locale: "en",
    stage: "stage_b",
  });

  const reasons = [...baseVerdict.reasons];
  const expectedTokens = parseMiraTokens(verifiedViDraft).map((t) => t.raw);
  const actualTokens = baseVerdict.tokens.map((t) => t.raw);

  // Compare exact ordered token sequence (ignoring optional auto-fixed caveat if identical)
  const sameOrderAndSet =
    expectedTokens.length === actualTokens.length &&
    expectedTokens.every((tok, idx) => actualTokens[idx] === tok);

  if (!sameOrderAndSet) {
    // Check if multiset differs vs only order differs
    const expSorted = [...expectedTokens].sort();
    const actSorted = [...actualTokens].sort();
    const sameMultiset =
      expSorted.length === actSorted.length &&
      expSorted.every((tok, idx) => actSorted[idx] === tok);
    if (!sameMultiset) {
      reasons.push("localization_token_mismatch");
    } else {
      reasons.push("localization_token_reordered");
    }
  }

  const uniqueReasons = [...new Set(reasons)];
  return {
    ok: uniqueReasons.length === 0,
    reasons: uniqueReasons,
    repairHint:
      uniqueReasons.length > 0
        ? `Localization failed: ${uniqueReasons.join(", ")}.`
        : null,
    tokens: baseVerdict.tokens,
    autoFixDimensionCaveat: baseVerdict.autoFixDimensionCaveat,
  };
}
