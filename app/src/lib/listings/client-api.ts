/**
 * Browser adapters for the public endpoints the listing page and account pages call:
 *
 * - A5: `POST /api/mira/quick`, `POST /api/leads`, `POST /api/questions` (§4.8)
 * - B3: `POST /api/mira/turn` (signed-in LC2, completion-only)
 * - B2: `GET /api/account/summary` (incl. owned listings + recent leads), `POST /api/account/complete-signup`
 *
 * The form-facing request types (`LeadRequest`, `QuestionRequest`) are the A3 view
 * contract; `toLeadWire` / `toQuestionWire` translate them into the exact strict Zod
 * bodies A5 validates (`lib/leads/service.ts`, `lib/questions/service.ts`): no `null`
 * for optional fields, `consent_accepted`, no unknown keys. Responses are classified
 * into small outcome sets the components map onto locked copy. A duplicate lead or
 * question is acknowledged exactly like a fresh one (generic acknowledgement, §3.4.9).
 *
 * This module is bundled into client components: it imports types only, never the
 * copy table.
 */
import { LIFECYCLES, VISIBILITIES, type Lifecycle, type Visibility } from "@/lib/account/listing-state";
import type { Locale } from "./schema";
import type { QuickAnswer, QuickAnswerState } from "./quick";

export type SubmitOutcome =
  | { kind: "success"; duplicate: boolean }
  | { kind: "turnstile" }
  | { kind: "rate_limited" }
  | { kind: "validation"; code: string | null }
  | { kind: "storage" }
  | { kind: "network" }
  | { kind: "unknown" };

const TIMEOUT_MS = 10_000;
const TURN_TIMEOUT_MS = 60_000;

async function postJson(url: string, body: unknown, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function getJson(url: string, timeoutMs = TIMEOUT_MS): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, {
      method: "GET",
      headers: { Accept: "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function readJson(res: Response): Promise<Record<string, unknown> | null> {
  try {
    const data: unknown = await res.json();
    return data && typeof data === "object" ? (data as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function str(value: unknown, max = 2000): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function int(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export async function classifyResponse(res: Response): Promise<SubmitOutcome> {
  const body = await readJson(res);
  const code = typeof body?.error === "string" ? body.error : null;
  if (res.status === 409) return { kind: "success", duplicate: true };
  if (res.ok) return { kind: "success", duplicate: body?.duplicate === true };
  if (res.status === 403) return { kind: "turnstile" };
  if (res.status === 429) return { kind: "rate_limited" };
  if (res.status === 400 || res.status === 422) return { kind: "validation", code };
  if (res.status >= 500) return { kind: "storage" };
  return { kind: "unknown" };
}

async function submit(url: string, body: unknown): Promise<SubmitOutcome> {
  try {
    const res = await postJson(url, body);
    return await classifyResponse(res);
  } catch {
    return { kind: "network" };
  }
}

/** Drop `null`, `undefined` and blank strings so A5's `.optional()` fields validate. */
function compact<T extends Record<string, unknown>>(input: T): Partial<T> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === null || value === undefined) continue;
    if (typeof value === "string" && value.trim() === "") continue;
    out[key] = value;
  }
  return out as Partial<T>;
}

// ---------------------------------------------------------------------------
// Leads (A5 `leadRequestSchema`)
// ---------------------------------------------------------------------------

export type LeadIntent = "viewing" | "question" | "offer";

export type LeadRequest = {
  slug: string;
  locale: Locale;
  source: "page_form" | "mira_card";
  name: string;
  phone: string | null;
  email: string | null;
  zalo: string | null;
  intent: LeadIntent;
  preferred_time: string | null;
  message: string | null;
  consent: true;
  /** Copy key of the notice the visitor agreed to; A5 records its own notice version. */
  consent_notice: "listing.lead_form.privacy_notice";
  copy_version: number;
  context: { view_id?: string; photo_id?: string; conversation_id?: string } | null;
  turnstile_token: string | null;
};

/** The exact strict body `POST /api/leads` validates. */
export type LeadWireBody = {
  intent: LeadIntent;
  slug: string;
  name: string;
  phone?: string;
  email?: string;
  zalo?: string;
  message?: string;
  preferred_time?: string;
  source: "page_form" | "mira_card";
  context?: { view_id?: string; photo_id?: string; conversation_id?: string };
  consent_accepted: true;
  locale: Locale;
  turnstile_token?: string;
};

export function toLeadWire(body: LeadRequest): LeadWireBody {
  const context = body.context ? compact(body.context) : null;
  return {
    ...(compact({
      phone: body.phone,
      email: body.email,
      zalo: body.zalo,
      message: body.message,
      preferred_time: body.preferred_time,
      turnstile_token: body.turnstile_token,
    }) as Partial<LeadWireBody>),
    slug: body.slug,
    name: body.name.trim(),
    intent: body.intent,
    source: body.source,
    ...(context && Object.keys(context).length ? { context } : {}),
    consent_accepted: true,
    locale: body.locale,
  };
}

export function submitLead(body: LeadRequest): Promise<SubmitOutcome> {
  return submit("/api/leads", toLeadWire(body));
}

// ---------------------------------------------------------------------------
// Questions (A5 `questionCreateSchema`)
// ---------------------------------------------------------------------------

export type QuestionRequest = {
  slug: string;
  locale: Locale;
  field_key: string | null;
  question_text: string;
  notify_email: string | null;
  notify_opt_in: boolean;
  turnstile_token: string | null;
  conversation_id?: string | null;
};

export type QuestionWireBody = {
  slug: string;
  locale: Locale;
  question_text: string;
  field_key?: string | null;
  notify_email?: string;
  notify_opt_in?: boolean;
  conversation_id?: string;
  turnstile_token?: string;
};

export function toQuestionWire(body: QuestionRequest): QuestionWireBody {
  const optIn = body.notify_opt_in && Boolean(body.notify_email?.trim());
  return {
    ...(compact({
      notify_email: optIn ? body.notify_email : null,
      conversation_id: body.conversation_id,
      turnstile_token: body.turnstile_token,
    }) as Partial<QuestionWireBody>),
    slug: body.slug,
    locale: body.locale,
    question_text: body.question_text,
    field_key: body.field_key ?? null,
    notify_opt_in: optIn,
  };
}

export function submitQuestion(body: QuestionRequest): Promise<SubmitOutcome> {
  return submit("/api/questions", toQuestionWire(body));
}

// ---------------------------------------------------------------------------
// Card rendering shared by Tier-0 and LC2 answers (locked copy is passed in)
// ---------------------------------------------------------------------------

/** The `mira.responses` strings the card mapper needs (pass `copy.mira.responses`). */
export type AnswerCopy = {
  confirmed_prefix: string;
  excluded_prefix: string;
  unknown_not_recorded: string;
  withheld_notice: string;
  fallback_honest: string;
};

function fill(template: string, values: Record<string, string>): string {
  return template.replace(/\{(\w+)\}/g, (match, key: string) => values[key] ?? match);
}

/** `{field}` reads mid-sentence in Vietnamese, so its first letter is lower-cased there. */
function fieldInSentence(label: string, locale: Locale): string {
  return locale === "vi" ? label.charAt(0).toLocaleLowerCase("vi") + label.slice(1) : label;
}

const FACT_STATES = new Set(["confirmed", "excluded", "unknown", "withheld"]);

/**
 * The caveats of a card as sentences. A short badge ("Taxes and fees not included") is left out
 * only when the sentence after it says the same in most of the same words; otherwise it stays.
 */
export function joinCaveats(caveats: string[]): string {
  const words = (text: string) => text.toLocaleLowerCase("vi").match(/[\p{L}\p{N}]+/gu) ?? [];
  return caveats
    .filter((caveat, i) => {
      const next = caveats[i + 1];
      const own = words(caveat);
      if (!next || !own.length || /[.!?]$/.test(caveat)) return true;
      const said = new Set(words(next.split(/[.!?](?:\s|$)/)[0]!));
      return own.filter((w) => said.has(w)).length / own.length < 0.6;
    })
    .map((caveat, i, all) => (i < all.length - 1 && !/[.!?]$/.test(caveat) ? `${caveat}.` : caveat))
    .join(" ");
}

/** Maps an A5 `fact.card` / `calc.card` / `faq.card` or a B3 fact/calc effect to a drawer card. */
export function cardToAnswer(raw: unknown, copy: AnswerCopy, locale: Locale): QuickAnswer | null {
  const card = asRecord(raw);
  if (!card) return null;
  const kind = card.kind ?? card.type;
  const caveats = Array.isArray(card.caveats)
    ? card.caveats.filter((c): c is string => typeof c === "string" && c.length <= 500)
    : [];
  const note = joinCaveats(caveats) || undefined;

  if (kind === "fact.card") {
    const fieldKey = str(card.field_key, 64);
    const label = str(card.label, 200) ?? fieldKey ?? "";
    const state = card.state;
    if (!fieldKey || typeof state !== "string" || !FACT_STATES.has(state)) return null;
    if (state === "confirmed" || state === "excluded") {
      const display = str(card.display, 500) ?? "";
      return {
        fieldKey,
        state,
        prefix: state === "confirmed" ? copy.confirmed_prefix : copy.excluded_prefix,
        text: display ? `${label}: ${display}` : label,
        note,
      };
    }
    const field = fieldInSentence(label, locale);
    if (state === "withheld") {
      return { fieldKey, state, text: fill(copy.withheld_notice, { field }), contact: true };
    }
    return {
      fieldKey,
      state: "unknown",
      text: fill(copy.unknown_not_recorded, { field }),
      askOwner: { fieldKey, label },
    };
  }

  if (kind === "calc.card") {
    const display = str(card.display, 500);
    if (!display) return null;
    return { fieldKey: str(card.calc_key, 64), state: "calc", prefix: copy.confirmed_prefix, text: display, note };
  }

  if (kind === "faq.card") {
    const answer = str(card.answer, 1000);
    if (!answer) return null;
    return { fieldKey: str(card.field_key, 64), state: "confirmed", text: answer, note: str(card.question, 500) ?? undefined };
  }

  return null;
}

// ---------------------------------------------------------------------------
// Tier-0 quick answers (A5 `POST /api/mira/quick`)
// ---------------------------------------------------------------------------

/** The strict body A5 validates: `{ slug, text, locale?, visitor_id? }`. */
export type QuickRequest = { slug: string; locale: Locale; text: string; visitor_id?: string };

export type QuickEffect = {
  effect_id: string;
  cmd: "jump" | "open_photo";
  view_id?: string;
  photo_id?: string;
  /** Server label (B3 effects); the drawer prefers its own locked chip copy. */
  label?: string;
};

export type QuickResult =
  | {
      kind: "answered";
      answers: QuickAnswer[];
      effects: QuickEffect[];
      /** A5 match kind (`single_field`, `compound`, `calc`, `tour_command`, …). */
      matchKind: string;
      /** Registry fields the matcher detected. */
      fieldKeys: string[];
    }
  | { kind: "unavailable" };

const VIEW_OR_PHOTO_ID = /^[A-Za-z0-9_.:-]{1,64}$/;

function parseQuickEffects(raw: unknown): QuickEffect[] {
  if (!Array.isArray(raw)) return [];
  const out: QuickEffect[] = [];
  raw.forEach((item, index) => {
    const e = asRecord(item);
    if (!e || e.kind !== "tour.command") return;
    if (e.cmd === "jump" && typeof e.view_id === "string" && VIEW_OR_PHOTO_ID.test(e.view_id)) {
      out.push({ effect_id: `q${index}-jump-${e.view_id}`, cmd: "jump", view_id: e.view_id, label: str(e.label, 200) ?? undefined });
    } else if (e.cmd === "open_photo" && typeof e.photo_id === "string" && VIEW_OR_PHOTO_ID.test(e.photo_id)) {
      out.push({
        effect_id: `q${index}-photo-${e.photo_id}`,
        cmd: "open_photo",
        photo_id: e.photo_id,
        view_id: typeof e.view_id === "string" ? e.view_id : undefined,
        label: str(e.label, 200) ?? undefined,
      });
    }
  });
  return out.slice(0, 4);
}

/** Parses A5's `{ ok, kind, cards, effects, answer_text, field_keys, … }` body. */
export function parseQuickResponse(body: unknown, copy: AnswerCopy, locale: Locale): QuickResult {
  const data = asRecord(body);
  if (!data || data.ok !== true || !Array.isArray(data.cards) || data.cards.length > 24) {
    return { kind: "unavailable" };
  }
  const answers = data.cards
    .map((card) => cardToAnswer(card, copy, locale))
    .filter((a): a is QuickAnswer => a !== null)
    .slice(0, 12);
  const effects = parseQuickEffects(data.effects);
  const matchKind = typeof data.kind === "string" ? data.kind : "unknown";
  const fieldKeys = Array.isArray(data.field_keys)
    ? data.field_keys.filter((k): k is string => typeof k === "string")
    : [];

  // Out of the registry: the honest fallback with the ask-owner escalation (§5.3.3).
  // (A5 returns only FAQ cards, or none, for this kind.)
  if (matchKind === "out_of_registry") {
    const text = str(data.answer_text, 1000);
    if (!answers.length) {
      answers.push({
        fieldKey: null,
        state: "fallback",
        text: text || copy.fallback_honest,
        askOwner: { fieldKey: null, label: "" },
      });
    } else {
      answers[answers.length - 1] = { ...answers[answers.length - 1], askOwner: { fieldKey: null, label: "" } };
    }
  }

  if (!answers.length && !effects.length) return { kind: "unavailable" };
  return { kind: "answered", answers, effects, matchKind, fieldKeys };
}

/**
 * Anything other than a valid 200 body (404, 5xx, rate limit, timeout, malformed
 * JSON) is `unavailable`; the drawer then falls back to its precomputed cards.
 */
export async function requestQuickAnswer(
  req: QuickRequest,
  copy: AnswerCopy,
): Promise<QuickResult> {
  try {
    const res = await postJson(
      "/api/mira/quick",
      compact({ slug: req.slug, text: req.text.slice(0, 500), locale: req.locale, visitor_id: req.visitor_id }),
      6_000,
    );
    if (!res.ok) return { kind: "unavailable" };
    return parseQuickResponse(await readJson(res), copy, req.locale);
  } catch {
    return { kind: "unavailable" };
  }
}

/** True when a server answer covers every field the precomputed chip answers. */
export function quickResultCoversChip(result: QuickResult, chipAnswers: QuickAnswer[]): boolean {
  if (result.kind !== "answered") return false;
  const needed = chipAnswers
    .map((a) => a.fieldKey)
    .filter((k): k is string => Boolean(k) && k !== "move_in_total" && k !== "taxes_and_fees_included");
  if (chipAnswers.some((a) => a.fieldKey === "move_in_total")) {
    return result.matchKind === "calc";
  }
  return needed.length > 0 && needed.every((k) => result.fieldKeys.includes(k));
}

/**
 * §4.8 counting rule: a complete, unambiguous Tier-0 match is answered free, even
 * for a signed-in visitor. Partial, compound-with-unknowns, withheld, FAQ-only and
 * unmatched questions are not complete and go to LC2.
 */
export function isCompleteQuickAnswer(result: QuickResult): boolean {
  if (result.kind !== "answered") return false;
  if (result.matchKind === "tour_command") return result.effects.length > 0;
  if (!["single_field", "compound", "calc"].includes(result.matchKind)) return false;
  return (
    result.answers.length > 0 &&
    result.answers.every((a) => (a.state === "confirmed" || a.state === "excluded" || a.state === "calc") && Boolean(a.prefix))
  );
}

// ---------------------------------------------------------------------------
// Account session (B2 `GET /api/account/summary`, `POST /api/account/complete-signup`)
// ---------------------------------------------------------------------------

export type EntitlementBalanceWire = { available: number; reserved: number; consumed: number };

export const OWNED_LISTING_STATUSES = ["draft", "published", "paused", "closed", "archived"] as const;
export type OwnedListingStatus = (typeof OWNED_LISTING_STATUSES)[number];
export const LEAD_INTENTS = ["viewing", "question", "offer"] as const satisfies readonly LeadIntent[];

/** One property owned by the signed-in account (migration 012 `account_list_listings`). */
export type OwnedListingWire = {
  id: string;
  slug: string;
  title: string;
  status: OwnedListingStatus;
  plan_status: "verified" | "estimated";
  unit_precision: "exact" | "floor_band" | "hidden";
  property_type: "ResidentialLease" | "Residential";
  list_price: number | null;
  list_price_currency: string;
  list_price_frequency: "Monthly" | "OneTime" | null;
  published_at: string | null;
  modification_timestamp: string;
  lead_count: number;
  open_question_count: number;
  /** Names the listing in `/account/listings/<short_id>`. */
  short_id: string;
  lifecycle: Lifecycle;
  visibility: Visibility;
  expires_at: string | null;
  /** A visitor can open `/p/<slug>` right now. */
  reachable: boolean;
  /** Whether this person may answer the listing's questions. The count alone is for every member. */
  can_answer: boolean;
};

/** Lead summary without contact fields (migration 012 `account_list_leads`). */
export type RecentLeadWire = {
  id: string;
  listing_id: string;
  listing_slug: string;
  listing_title: string;
  name: string;
  intent: LeadIntent | null;
  created_at: string;
};

export type AccountSummaryResponse =
  | { authenticated: false }
  | {
      authenticated: true;
      completed: false;
      status: "missing" | "pending" | "suspended" | "unavailable";
    }
  | {
      authenticated: true;
      completed: true;
      status: "verified";
      grant_status: "granted" | "duplicate_identity";
      balances: { tour_credit: EntitlementBalanceWire; chat_message: EntitlementBalanceWire };
      chat: { available: number; allowance: number };
      referral: {
        code: string | null;
        invite_path: string | null;
        invite_url: string | null;
        referred_count: number;
        rewarded_count: number;
        in_review_count: number;
        tour_credits_earned: number;
      };
      /** `unavailable` when the owner reads failed; the rest of the summary still loads. */
      owner_dashboard: "ready" | "unavailable";
      owned_listings: OwnedListingWire[];
      recent_leads: RecentLeadWire[];
    };

export type AccountSummary = Extract<AccountSummaryResponse, { completed: true }>;

export type AccountSession =
  | { kind: "signed_out" }
  | { kind: "needs_completion" }
  | { kind: "suspended" }
  | { kind: "signed_in"; summary: AccountSummary }
  | { kind: "unavailable" };

function parseBalance(raw: unknown): EntitlementBalanceWire | null {
  const b = asRecord(raw);
  if (!b) return null;
  const available = int(b.available);
  const reserved = int(b.reserved);
  const consumed = int(b.consumed);
  return available === null || reserved === null || consumed === null ? null : { available, reserved, consumed };
}

function oneOf<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === "string" && (allowed as readonly string[]).includes(value) ? (value as T) : null;
}

function parseOwnedListing(raw: unknown): OwnedListingWire | null {
  const r = asRecord(raw);
  if (!r) return null;
  const id = str(r.id, 64);
  const slug = str(r.slug, 64);
  const title = str(r.title, 500);
  const status = oneOf(r.status, OWNED_LISTING_STATUSES);
  const modified = str(r.modification_timestamp, 64);
  const shortId = str(r.short_id, 16);
  const lifecycle = oneOf(r.lifecycle, LIFECYCLES);
  if (!id || !slug || !title || !status || !modified || !shortId || !lifecycle) return null;
  const price = typeof r.list_price === "number" && Number.isFinite(r.list_price) && r.list_price >= 0 ? r.list_price : null;
  return {
    id,
    slug,
    title,
    status,
    plan_status: oneOf(r.plan_status, ["verified", "estimated"] as const) ?? "estimated",
    unit_precision: oneOf(r.unit_precision, ["exact", "floor_band", "hidden"] as const) ?? "floor_band",
    property_type: oneOf(r.property_type, ["ResidentialLease", "Residential"] as const) ?? "ResidentialLease",
    list_price: price,
    list_price_currency: str(r.list_price_currency, 8) ?? "VND",
    list_price_frequency: oneOf(r.list_price_frequency, ["Monthly", "OneTime"] as const),
    published_at: str(r.published_at, 64),
    modification_timestamp: modified,
    lead_count: int(r.lead_count) ?? 0,
    open_question_count: int(r.open_question_count) ?? 0,
    short_id: shortId,
    lifecycle,
    // Whatever is unclear is shown as the more private of the two.
    visibility: oneOf(r.visibility, VISIBILITIES) ?? "private",
    expires_at: str(r.expires_at, 64),
    reachable: r.reachable === true,
    can_answer: r.can_answer === true,
  };
}

function parseRecentLead(raw: unknown): RecentLeadWire | null {
  const r = asRecord(raw);
  if (!r) return null;
  const id = str(r.id, 64);
  const listingId = str(r.listing_id, 64);
  const slug = str(r.listing_slug, 64);
  const title = str(r.listing_title, 500);
  const name = str(r.name, 500);
  const created = str(r.created_at, 64);
  if (!id || !listingId || !slug || !title || !name || !created) return null;
  return {
    id,
    listing_id: listingId,
    listing_slug: slug,
    listing_title: title,
    name,
    intent: oneOf(r.intent, LEAD_INTENTS),
    created_at: created,
  };
}

function parseList<T>(raw: unknown, parse: (item: unknown) => T | null): T[] {
  return Array.isArray(raw) ? raw.map(parse).filter((x): x is T => x !== null) : [];
}

export function parseAccountSummary(body: unknown): AccountSession {
  const data = asRecord(body);
  if (!data) return { kind: "unavailable" };
  if (data.authenticated === false) return { kind: "signed_out" };
  if (data.authenticated !== true) return { kind: "unavailable" };
  if (data.completed !== true) {
    if (data.status === "suspended") return { kind: "suspended" };
    if (data.status === "unavailable") return { kind: "unavailable" };
    return { kind: "needs_completion" };
  }
  const balances = asRecord(data.balances);
  const tour = parseBalance(balances?.tour_credit);
  const chat = parseBalance(balances?.chat_message);
  const ref = asRecord(data.referral);
  const allowance = int(asRecord(data.chat)?.allowance) ?? 10;
  if (!tour || !chat || !ref) return { kind: "unavailable" };
  return {
    kind: "signed_in",
    summary: {
      authenticated: true,
      completed: true,
      status: "verified",
      grant_status: data.grant_status === "duplicate_identity" ? "duplicate_identity" : "granted",
      balances: { tour_credit: tour, chat_message: chat },
      chat: { available: chat.available, allowance },
      referral: {
        code: str(ref.code, 64),
        invite_path: str(ref.invite_path, 128),
        invite_url: str(ref.invite_url, 512),
        referred_count: int(ref.referred_count) ?? 0,
        rewarded_count: int(ref.rewarded_count) ?? 0,
        in_review_count: int(ref.in_review_count) ?? 0,
        tour_credits_earned: int(ref.tour_credits_earned) ?? 0,
      },
      owner_dashboard: data.owner_dashboard === "unavailable" ? "unavailable" : "ready",
      owned_listings: parseList(data.owned_listings, parseOwnedListing),
      recent_leads: parseList(data.recent_leads, parseRecentLead),
    },
  };
}

/** Signed-out is a normal 200 answer; only transport or storage trouble is `unavailable`. */
export async function getAccountSession(): Promise<AccountSession> {
  try {
    const res = await getJson("/api/account/summary");
    if (!res.ok && res.status !== 503) return { kind: "unavailable" };
    return parseAccountSummary(await readJson(res));
  } catch {
    return { kind: "unavailable" };
  }
}

export type CompleteSignupResponse =
  | {
      ok: true;
      outcome: "completed";
      source: "executed" | "replayed";
      grant_status: "granted" | "duplicate_identity";
      granted: { tour_credits: number; chat_messages: number };
      referral: "pending" | "rewarded" | "held_review" | "rejected" | "ineligible" | null;
    }
  | { ok: false; error: string };

export type CompleteSignupOutcome =
  | { kind: "completed"; grantStatus: "granted" | "duplicate_identity" }
  | { kind: "unauthenticated" }
  | { kind: "rate_limited" }
  | { kind: "refused"; code: string }
  | { kind: "unavailable" };

/** Runs the verified-session bridge. Idempotent: safe to call after every sign-in. */
export async function completeAccountSignup(locale: Locale): Promise<CompleteSignupOutcome> {
  try {
    const res = await postJson("/api/account/complete-signup", { locale });
    const body = await readJson(res);
    if (res.ok && body?.ok === true) {
      return {
        kind: "completed",
        grantStatus: body.grant_status === "duplicate_identity" ? "duplicate_identity" : "granted",
      };
    }
    if (res.status === 401) return { kind: "unauthenticated" };
    if (res.status === 429) return { kind: "rate_limited" };
    if (res.status === 403 || res.status === 404) {
      return { kind: "refused", code: typeof body?.error === "string" ? body.error : "refused" };
    }
    return { kind: "unavailable" };
  } catch {
    return { kind: "unavailable" };
  }
}

// ---------------------------------------------------------------------------
// Signed-in LC2 Mira (B3 `POST /api/mira/turn`)
// ---------------------------------------------------------------------------

export type MiraTurnRequest = {
  slug: string;
  locale: Locale;
  text: string;
  /** Per-message idempotency key (UUID); reuse it verbatim to retry the same message. */
  clientTurnId: string;
  conversationId?: string | null;
};

/** The strict body B3 validates (`miraTurnRequestSchema`). */
export type MiraTurnWireBody = {
  slug: string;
  locale: Locale;
  text: string;
  client_turn_id: string;
  conversation_id?: string;
  channel: "web";
};

export function toMiraTurnWire(req: MiraTurnRequest): MiraTurnWireBody {
  return {
    slug: req.slug,
    locale: req.locale,
    text: req.text.trim().slice(0, 1000),
    client_turn_id: req.clientTurnId,
    ...(req.conversationId ? { conversation_id: req.conversationId } : {}),
    channel: "web",
  };
}

export type MiraTurnResult =
  | {
      kind: "answered";
      turnId: string;
      conversationId: string;
      /** The verified, rendered assistant text (never draft bytes). */
      text: string;
      fallback: boolean;
      resting: boolean;
      charged: boolean;
      replayed: boolean;
      /** Messages left after this turn, when the server reports it. */
      messagesRemaining: number | null;
      cards: QuickAnswer[];
      effects: QuickEffect[];
      /** Offer ask-the-owner (an unrecorded `question.card`). */
      askOwner: { fieldKey: string | null; label: string } | null;
      /** Offer the lead form (`lead.offer`). */
      contact: boolean;
    }
  | { kind: "unauthenticated" }
  | { kind: "quota_exhausted" }
  | { kind: "rate_limited" }
  | { kind: "consent_required" }
  | { kind: "in_progress" }
  | { kind: "error"; code: string | null }
  | { kind: "network" };

function parseTurnEffects(
  raw: unknown,
  copy: AnswerCopy,
  locale: Locale,
): Pick<Extract<MiraTurnResult, { kind: "answered" }>, "cards" | "effects" | "askOwner" | "contact"> {
  const cards: QuickAnswer[] = [];
  const effects: QuickEffect[] = [];
  let askOwner: { fieldKey: string | null; label: string } | null = null;
  let contact = false;
  if (!Array.isArray(raw)) return { cards, effects, askOwner, contact };

  for (const item of raw.slice(0, 24)) {
    const e = asRecord(item);
    if (!e) continue;
    switch (e.type) {
      case "tour.jump":
        if (typeof e.effect_id === "string" && typeof e.view_id === "string" && VIEW_OR_PHOTO_ID.test(e.view_id)) {
          effects.push({ effect_id: e.effect_id, cmd: "jump", view_id: e.view_id, label: str(e.label, 200) ?? undefined });
        }
        break;
      case "tour.open_photo":
        if (typeof e.effect_id === "string" && typeof e.photo_id === "string" && VIEW_OR_PHOTO_ID.test(e.photo_id)) {
          effects.push({
            effect_id: e.effect_id,
            cmd: "open_photo",
            photo_id: e.photo_id,
            view_id: typeof e.view_id === "string" ? e.view_id : undefined,
            label: str(e.label, 200) ?? undefined,
          });
        }
        break;
      case "fact.card":
      case "calc.card": {
        const card = cardToAnswer(e, copy, locale);
        if (card) cards.push(card);
        break;
      }
      case "question.card":
        if (e.recorded !== true) {
          const keys = Array.isArray(e.field_keys) ? e.field_keys.filter((k): k is string => typeof k === "string") : [];
          askOwner = { fieldKey: keys[0] ?? null, label: "" };
        }
        break;
      case "lead.offer":
        contact = true;
        break;
      default:
        break;
    }
  }
  return { cards: cards.slice(0, 12), effects: effects.slice(0, 4), askOwner, contact };
}

/** Parses B3's committed-turn body or its refusal (`{ ok:false, error, charged:false }`). */
export function parseMiraTurnResponse(
  status: number,
  body: unknown,
  copy: AnswerCopy,
  locale: Locale,
): MiraTurnResult {
  const data = asRecord(body);
  if (status === 200 && data?.ok === true) {
    const turnId = str(data.turn_id, 128);
    const conversationId = str(data.conversation_id, 128);
    const text = str(data.text, 4000) ?? "";
    if (!turnId || !conversationId) return { kind: "error", code: "malformed" };
    const remaining = data.messages_remaining;
    return {
      kind: "answered",
      turnId,
      conversationId,
      text,
      fallback: data.status === "fallback" || data.gate_outcome === "fallback",
      resting: data.resting === true,
      charged: data.charged === true,
      replayed: data.replayed === true,
      messagesRemaining: int(remaining),
      ...parseTurnEffects(data.effects, copy, locale),
    };
  }
  const code = typeof data?.error === "string" ? data.error : null;
  if (status === 401 || code === "unauthenticated") return { kind: "unauthenticated" };
  if (code === "quota_exhausted") return { kind: "quota_exhausted" };
  if (status === 429) return { kind: "rate_limited" };
  if (code === "consent_required") return { kind: "consent_required" };
  if (code === "turn_in_progress") return { kind: "in_progress" };
  return { kind: "error", code };
}

export async function sendMiraTurn(req: MiraTurnRequest, copy: AnswerCopy): Promise<MiraTurnResult> {
  let res: Response;
  try {
    res = await postJson("/api/mira/turn", toMiraTurnWire(req), TURN_TIMEOUT_MS);
  } catch {
    return { kind: "network" };
  }
  return parseMiraTurnResponse(res.status, await readJson(res), copy, req.locale);
}

/** Fresh per-message idempotency key. */
export function newClientTurnId(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export type { QuickAnswer, QuickAnswerState };
