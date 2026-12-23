/**
 * Browser adapters for the broker/landlord intake workspace (§5.4, §8.4 Slice C5).
 *
 * - C2: `POST /api/intake/draft`, `GET|PATCH /api/intake/draft/<id>`,
 *   `POST /api/intake/draft/<id>/submit`, `GET /api/intake/jobs`
 * - C3: `POST /api/intake/mira/turn` (optional; the workspace never depends on it)
 *
 * Form → wire builders produce bodies that the server's own Zod schemas
 * (`IntakeDraftPatchSchema`, `IntakeSubmitRequestSchema`) accept; the tests assert
 * that. **The exact unit never leaves the location card**: the Mira wire body has no
 * site fields at all, and any occurrence of the unit typed into chat is masked
 * before the request is built (§5.4 "The exact unit never enters a model prompt").
 *
 * Bundled into client components: type-only imports from server modules.
 */
import type {
  DraftChecklistStatus,
  IntakeDraftPatch,
  IntakeDraftPayload,
  IntakeFieldEntry,
  IntakeIntent,
  IntakeSubmitRequest,
  IntakeUnitPrecision,
  TourJobStatus,
} from "@/lib/intake/schema";
import type { MediaAssetStatus, MediaKind } from "@/lib/uploads/constants";
import type { Locale } from "@/lib/listings/schema";

const TIMEOUT_MS = 15_000;
const TURN_TIMEOUT_MS = 60_000;

// ---------------------------------------------------------------------------
// Transport
// ---------------------------------------------------------------------------

export type ApiFailure =
  | { kind: "unauthenticated" }
  | { kind: "not_verified" }
  | { kind: "rate_limited" }
  | { kind: "network" }
  | { kind: "error"; status: number; code: string | null; details: Record<string, unknown> | null };

export type ApiResult<T> = { kind: "ok"; data: T } | ApiFailure;

export type JsonResponse = { status: number; body: Record<string, unknown> | null };
export type JsonFetcher = (url: string, init: { method: "GET" | "POST" | "PATCH"; body?: unknown; timeoutMs?: number }) => Promise<JsonResponse>;

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown, max = 4000): string | null {
  return typeof value === "string" && value.length <= max ? value : null;
}

function nonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;
}

export const defaultJsonFetcher: JsonFetcher = async (url, init) => {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), init.timeoutMs ?? TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: init.method,
      headers: {
        Accept: "application/json",
        ...(init.body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      credentials: "same-origin",
      cache: "no-store",
      signal: controller.signal,
    });
    let body: Record<string, unknown> | null = null;
    try {
      body = asRecord(await res.json());
    } catch {
      body = null;
    }
    return { status: res.status, body };
  } finally {
    clearTimeout(timer);
  }
};

export function classifyFailure(res: JsonResponse): ApiFailure {
  const code = typeof res.body?.error === "string" ? res.body.error : null;
  if (res.status === 401 || code === "unauthenticated") return { kind: "unauthenticated" };
  if (code === "account_not_verified") return { kind: "not_verified" };
  if (res.status === 429 || code === "rate_limited") return { kind: "rate_limited" };
  return { kind: "error", status: res.status, code, details: asRecord(res.body?.details) };
}

async function call<T>(
  fetcher: JsonFetcher,
  url: string,
  init: Parameters<JsonFetcher>[1],
  parse: (body: Record<string, unknown>) => T | null,
): Promise<ApiResult<T>> {
  let res: JsonResponse;
  try {
    res = await fetcher(url, init);
  } catch {
    return { kind: "network" };
  }
  if (res.status >= 200 && res.status < 300 && res.body?.ok === true) {
    const data = parse(res.body);
    return data === null ? { kind: "error", status: res.status, code: "malformed", details: null } : { kind: "ok", data };
  }
  return classifyFailure(res);
}

// ---------------------------------------------------------------------------
// Draft detail (C2 `DraftDetailView`)
// ---------------------------------------------------------------------------

export type DraftStatus = "open" | "submitted" | "abandoned";

export type IntakeAsset = {
  id: string;
  kind: MediaKind;
  status: MediaAssetStatus;
  sizeBytes: number;
  sha256: string | null;
  originalFilename: string | null;
  createdAt: string | null;
};

export type IntakeDraftDetail = {
  draft: {
    id: string;
    status: DraftStatus;
    payload: IntakeDraftPayload;
    totalBytes: number;
    updatedAt: string | null;
  };
  assets: IntakeAsset[];
  checklist: DraftChecklistStatus;
};

const MEDIA_KINDS: readonly MediaKind[] = ["photo", "video", "document"];
const ASSET_STATUSES: readonly MediaAssetStatus[] = ["uploading", "uploaded", "verified", "rejected", "deleted"];

export function parseAsset(raw: unknown): IntakeAsset | null {
  const a = asRecord(raw);
  if (!a) return null;
  const id = str(a.id, 64);
  const kind = MEDIA_KINDS.find((k) => k === a.kind);
  const status = ASSET_STATUSES.find((s) => s === a.status);
  const sizeBytes = nonNegInt(a.sizeBytes);
  if (!id || !kind || !status || sizeBytes === null) return null;
  return {
    id,
    kind,
    status,
    sizeBytes,
    sha256: str(a.sha256, 64),
    originalFilename: str(a.originalFilename, 255),
    createdAt: str(a.createdAt, 64),
  };
}

function parseChecklist(raw: unknown): DraftChecklistStatus | null {
  const c = asRecord(raw);
  if (!c) return null;
  const counts = asRecord(c.mediaCounts);
  const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const step = c.step;
  if (step !== "collect_location" && step !== "upload_media" && step !== "attest_rights" && step !== "ready") return null;
  return {
    step,
    readyToSubmit: c.readyToSubmit === true,
    missing: strings(c.missing),
    missingLocationFields: strings(c.missingLocationFields) as DraftChecklistStatus["missingLocationFields"],
    warnings: strings(c.warnings),
    mediaCounts: {
      photo: nonNegInt(counts?.photo) ?? 0,
      video: nonNegInt(counts?.video) ?? 0,
      document: nonNegInt(counts?.document) ?? 0,
    },
  };
}

export function parseDraftDetail(body: Record<string, unknown>): IntakeDraftDetail | null {
  const draft = asRecord(body.draft);
  const id = str(draft?.id, 64);
  const status = draft?.status;
  const checklist = parseChecklist(body.checklist);
  if (!draft || !id || (status !== "open" && status !== "submitted" && status !== "abandoned") || !checklist) return null;
  const payload = (asRecord(draft.payload) ?? {}) as IntakeDraftPayload;
  const assets = Array.isArray(body.assets) ? body.assets.map(parseAsset).filter((a): a is IntakeAsset => a !== null) : [];
  return {
    draft: { id, status, payload, totalBytes: nonNegInt(draft.totalBytes) ?? 0, updatedAt: str(draft.updatedAt, 64) },
    assets,
    checklist,
  };
}

export function createOrOpenDraft(fetcher: JsonFetcher = defaultJsonFetcher): Promise<ApiResult<IntakeDraftDetail>> {
  return call(fetcher, "/api/intake/draft", { method: "POST", body: {} }, parseDraftDetail);
}

export function fetchDraft(draftId: string, fetcher: JsonFetcher = defaultJsonFetcher): Promise<ApiResult<IntakeDraftDetail>> {
  return call(fetcher, `/api/intake/draft/${encodeURIComponent(draftId)}`, { method: "GET" }, parseDraftDetail);
}

export function patchDraft(
  draftId: string,
  patch: IntakeDraftPatch,
  fetcher: JsonFetcher = defaultJsonFetcher,
): Promise<ApiResult<IntakeDraftDetail>> {
  return call(fetcher, `/api/intake/draft/${encodeURIComponent(draftId)}`, { method: "PATCH", body: patch }, parseDraftDetail);
}

// ---------------------------------------------------------------------------
// Submit (C2 `POST /api/intake/draft/<id>/submit`)
// ---------------------------------------------------------------------------

export type SubmitResult = {
  outcome: "submitted" | "replayed";
  job: { id: string; status: TourJobStatus };
  availableCredits: number;
};

export function buildSubmitBody(input: {
  idempotencyKey: string;
  rightsNoticeVersion?: string | null;
  rightsNoticeDigest?: string | null;
}): IntakeSubmitRequest {
  return {
    idempotency_key: input.idempotencyKey,
    rights_attested: true,
    ...(input.rightsNoticeVersion ? { rights_notice_version: input.rightsNoticeVersion } : {}),
    ...(input.rightsNoticeDigest ? { rights_notice_digest: input.rightsNoticeDigest } : {}),
  };
}

export function submitDraft(
  draftId: string,
  body: IntakeSubmitRequest,
  fetcher: JsonFetcher = defaultJsonFetcher,
): Promise<ApiResult<SubmitResult>> {
  return call(fetcher, `/api/intake/draft/${encodeURIComponent(draftId)}/submit`, { method: "POST", body }, (b) => {
    const job = asRecord(b.job);
    const id = str(job?.id, 64);
    const status = str(job?.status, 32) as TourJobStatus | null;
    if (!id || !status) return null;
    return {
      outcome: b.outcome === "replayed" ? "replayed" : "submitted",
      job: { id, status },
      availableCredits: nonNegInt(b.availableCredits) ?? 0,
    };
  });
}

// ---------------------------------------------------------------------------
// Jobs (C2 `GET /api/intake/jobs`)
// ---------------------------------------------------------------------------

export const JOB_STATUSES: readonly TourJobStatus[] = [
  "submitted",
  "accepted",
  "in_progress",
  "needs_info",
  "review",
  "published",
  "rejected",
  "cancelled",
];

export type IntakeJob = {
  id: string;
  draftId: string;
  status: TourJobStatus;
  stateReason: string | null;
  createdAt: string | null;
  updatedAt: string | null;
};

export function parseJobs(body: Record<string, unknown>): IntakeJob[] | null {
  if (!Array.isArray(body.jobs)) return null;
  const out: IntakeJob[] = [];
  for (const raw of body.jobs.slice(0, 50)) {
    const j = asRecord(raw);
    const id = str(j?.id, 64);
    const status = JOB_STATUSES.find((s) => s === j?.status);
    if (!j || !id || !status) continue;
    out.push({
      id,
      draftId: str(j.draftId, 64) ?? "",
      status,
      stateReason: str(j.stateReason, 1000),
      createdAt: str(j.createdAt, 64),
      updatedAt: str(j.updatedAt, 64),
    });
  }
  return out;
}

export function fetchJobs(fetcher: JsonFetcher = defaultJsonFetcher): Promise<ApiResult<IntakeJob[]>> {
  return call(fetcher, "/api/intake/jobs", { method: "GET" }, parseJobs);
}

// ---------------------------------------------------------------------------
// Card models and form → patch builders
// ---------------------------------------------------------------------------

export const INTAKE_CARDS = ["location", "media", "property", "terms", "privacy", "review"] as const;
export type IntakeCardId = (typeof INTAKE_CARDS)[number];

export function isIntakeCardId(value: unknown): value is IntakeCardId {
  return typeof value === "string" && (INTAKE_CARDS as readonly string[]).includes(value);
}

export type LocationForm = {
  address: string;
  city: string;
  development: string;
  building: string;
  floor: string;
  unit: string;
};

export function locationFormFromPayload(payload: IntakeDraftPayload): LocationForm {
  const s = payload.site ?? {};
  return {
    address: s.address ?? "",
    city: s.city ?? "",
    development: s.development ?? "",
    building: s.building ?? "",
    floor: s.floor === null || s.floor === undefined ? "" : String(s.floor),
    unit: s.unit ?? "",
  };
}

/** `16` → 16, `-1` → -1, `16A` / `G` stay strings (the schema accepts both). */
export function parseFloor(raw: string): number | string | null {
  const value = raw.trim().slice(0, 16);
  if (!value) return null;
  if (/^-?\d{1,3}$/.test(value)) {
    const n = Number(value);
    if (n >= -5 && n <= 200) return n;
  }
  return value;
}

const clip = (value: string, max: number): string | null => {
  const v = value.trim();
  return v ? v.slice(0, max) : null;
};

/** The location card's own PATCH. The only request in the app that carries `site.unit`. */
export function buildSitePatch(form: LocationForm): IntakeDraftPatch {
  return {
    site: {
      address: clip(form.address, 240),
      city: clip(form.city, 120),
      development: clip(form.development, 160),
      building: clip(form.building, 120),
      floor: parseFloor(form.floor),
      unit: clip(form.unit, 32),
    },
  };
}

export type TriState = "" | "yes" | "no";

export type PropertyTermsForm = {
  intent: IntakeIntent;
  list_price: string;
  deposit_months: string;
  advance_payment_months: string;
  min_lease_months: string;
  management_fee_vnd: string;
  taxes_and_fees_included: TriState;
  fee_responsibility_note: string;
  pet_policy: string;
  parking_policy: string;
  foreigner_registration_supported: TriState;
  legal_status: string;
  living_area: string;
  bedrooms_total: string;
  bathrooms_total_integer: string;
  furnishing_level: string;
  balcony_direction: string;
  main_door_direction: string;
  furniture_items: string;
  appliance_items: string;
  renovation_notes: string;
};

/** Mirrors `contracts/listing-fields.seed.json` `applies_to` (asserted in tests). */
export const LEASE_ONLY_FIELDS = ["deposit_months", "advance_payment_months", "min_lease_months", "foreigner_registration_supported"] as const;
export const SALE_ONLY_FIELDS = ["legal_status"] as const;

export const ENUM_OPTIONS = {
  furnishing_level: ["full", "basic", "bare"],
  balcony_direction: ["North", "Northeast", "East", "Southeast", "South", "Southwest", "West", "Northwest"],
  main_door_direction: ["North", "Northeast", "East", "Southeast", "South", "Southwest", "West", "Northwest"],
  pet_policy: ["allowed", "cats_only", "small_pets", "not_allowed", "negotiable"],
  parking_policy: ["included", "paid_available", "waitlist", "not_available"],
  legal_status: ["pink_book", "red_book", "spa_contract", "pending_book", "lease_50yr"],
} as const;
export type EnumFieldKey = keyof typeof ENUM_OPTIONS;

function entryValue(entry: IntakeFieldEntry | undefined): unknown {
  return entry && entry.state === "confirmed" ? entry.value : undefined;
}

function numText(entry: IntakeFieldEntry | undefined): string {
  const v = entryValue(entry);
  return typeof v === "number" ? String(v) : "";
}

function textOf(entry: IntakeFieldEntry | undefined): string {
  const v = entryValue(entry);
  if (typeof v === "string") return v;
  if (v && typeof v === "object" && !Array.isArray(v) && "vi" in v) return (v as { vi: string }).vi;
  return "";
}

function listText(entry: IntakeFieldEntry | undefined): string {
  const v = entryValue(entry);
  if (!Array.isArray(v)) return "";
  return v.map((x) => (typeof x === "string" ? x : x.item)).join(", ");
}

function triOf(entry: IntakeFieldEntry | undefined): TriState {
  if (!entry) return "";
  if (entry.state === "excluded") return "no";
  return entry.value === true ? "yes" : "";
}

function enumOf(key: EnumFieldKey, entry: IntakeFieldEntry | undefined): string {
  const v = entryValue(entry);
  return typeof v === "string" && (ENUM_OPTIONS[key] as readonly string[]).includes(v) ? v : "";
}

export function propertyTermsFormFromPayload(payload: IntakeDraftPayload): PropertyTermsForm {
  const f = payload.fields ?? {};
  return {
    intent: payload.intent ?? (payload.property_type === "Residential" ? "sale" : "rent"),
    list_price: numText(f.list_price),
    deposit_months: numText(f.deposit_months),
    advance_payment_months: numText(f.advance_payment_months),
    min_lease_months: numText(f.min_lease_months),
    management_fee_vnd: numText(f.management_fee_vnd),
    taxes_and_fees_included: triOf(f.taxes_and_fees_included),
    fee_responsibility_note: textOf(f.fee_responsibility_note),
    pet_policy: enumOf("pet_policy", f.pet_policy),
    parking_policy: enumOf("parking_policy", f.parking_policy),
    foreigner_registration_supported: triOf(f.foreigner_registration_supported),
    legal_status: enumOf("legal_status", f.legal_status),
    living_area: numText(f.living_area),
    bedrooms_total: numText(f.bedrooms_total),
    bathrooms_total_integer: numText(f.bathrooms_total_integer),
    furnishing_level: enumOf("furnishing_level", f.furnishing_level),
    balcony_direction: enumOf("balcony_direction", f.balcony_direction),
    main_door_direction: enumOf("main_door_direction", f.main_door_direction),
    furniture_items: listText(f.furniture_items),
    appliance_items: listText(f.appliance_items),
    renovation_notes: payload.renovation_notes ?? "",
  };
}

/** VND amounts: digits only (`15.000.000`, `15,000,000 ₫` → 15000000). */
export function parseVnd(raw: string): number | null {
  const digits = raw.replace(/[^\d]/g, "");
  if (!digits || digits.length > 15) return null;
  const n = Number(digits);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

export function parseCount(raw: string, max = 99): number | null {
  const v = raw.trim();
  if (!/^\d{1,3}$/.test(v)) return null;
  const n = Number(v);
  return n <= max ? n : null;
}

/** m² with a comma or dot decimal (`74,6` → 74.6). */
export function parseArea(raw: string): number | null {
  const v = raw.trim().replace(",", ".");
  if (!/^\d{1,5}(\.\d{1,2})?$/.test(v)) return null;
  const n = Number(v);
  return n > 0 && n < 100_000 ? n : null;
}

function items(raw: string): string[] | null {
  const list = raw
    .split(/[,\n;]/)
    .map((s) => s.trim().slice(0, 120))
    .filter(Boolean)
    .slice(0, 40);
  return list.length ? list : null;
}

const confirmed = (value: IntakeFieldEntry["value"], extra: Partial<Extract<IntakeFieldEntry, { state: "confirmed" }>> = {}): IntakeFieldEntry =>
  ({ state: "confirmed", value, ...extra }) as IntakeFieldEntry;

function tri(value: TriState): IntakeFieldEntry | null {
  if (value === "yes") return confirmed(true);
  if (value === "no") return { state: "excluded", value: false };
  return null;
}

/**
 * Property + terms PATCH. Every key the cards own is sent: a blank becomes `null`,
 * which removes the field so it publishes as `unknown`, never guessed (§5.4).
 * "Not included" is `excluded`, distinct from blank. Fields that do not apply to the
 * chosen intent are cleared.
 */
export function buildPropertyTermsPatch(form: PropertyTermsForm): IntakeDraftPatch {
  const lease = form.intent === "rent";
  const n = (v: number | null, extra: Partial<Extract<IntakeFieldEntry, { state: "confirmed" }>> = {}) =>
    v === null ? null : confirmed(v, extra);
  const s = (v: string, max: number) => {
    const t = v.trim().slice(0, max);
    return t ? confirmed(t) : null;
  };
  const e = (key: EnumFieldKey, v: string) => ((ENUM_OPTIONS[key] as readonly string[]).includes(v) ? confirmed(v) : null);
  const list = (v: string) => {
    const l = items(v);
    return l ? confirmed(l) : null;
  };

  const fields: Record<string, IntakeFieldEntry | null> = {
    list_price: n(parseVnd(form.list_price), { currency: "VND", frequency: lease ? "Monthly" : "OneTime" }),
    management_fee_vnd: n(parseVnd(form.management_fee_vnd), { currency: "VND", frequency: "Monthly" }),
    taxes_and_fees_included: tri(form.taxes_and_fees_included),
    fee_responsibility_note: s(form.fee_responsibility_note, 500),
    pet_policy: e("pet_policy", form.pet_policy),
    parking_policy: e("parking_policy", form.parking_policy),
    deposit_months: lease ? n(parseCount(form.deposit_months, 24)) : null,
    advance_payment_months: lease ? n(parseCount(form.advance_payment_months, 24)) : null,
    min_lease_months: lease ? n(parseCount(form.min_lease_months, 120)) : null,
    foreigner_registration_supported: lease ? tri(form.foreigner_registration_supported) : null,
    legal_status: lease ? null : e("legal_status", form.legal_status),
    living_area: n(parseArea(form.living_area), { units: "SquareMeters" }),
    bedrooms_total: n(parseCount(form.bedrooms_total, 20)),
    bathrooms_total_integer: n(parseCount(form.bathrooms_total_integer, 20)),
    furnishing_level: e("furnishing_level", form.furnishing_level),
    balcony_direction: e("balcony_direction", form.balcony_direction),
    main_door_direction: e("main_door_direction", form.main_door_direction),
    furniture_items: list(form.furniture_items),
    appliance_items: list(form.appliance_items),
  };

  const notes = form.renovation_notes.slice(0, 2000);
  return {
    intent: form.intent,
    fields,
    renovation_notes: notes.trim() ? notes : null,
  };
}

/** Copy keys map to the schema values; `precision_hidden_*` is `hidden` (building only). */
export const PRECISION_OPTIONS = ["exact", "floor_band", "hidden"] as const satisfies readonly IntakeUnitPrecision[];
export type PrecisionOption = (typeof PRECISION_OPTIONS)[number];

export function buildPrivacyPatch(precision: PrecisionOption): IntakeDraftPatch {
  return { publication: { unit_precision: precision } };
}

export function buildAttestationPatch(input: {
  attested: boolean;
  noticeVersion?: string | null;
  noticeDigest?: string | null;
}): IntakeDraftPatch {
  return {
    attestation: {
      rights_attested: input.attested,
      ...(input.attested && input.noticeVersion ? { rights_notice_version: input.noticeVersion } : {}),
      ...(input.attested && input.noticeDigest ? { rights_notice_digest: input.noticeDigest } : {}),
    },
  };
}

// ---------------------------------------------------------------------------
// Checklist completeness (six locked steps)
// ---------------------------------------------------------------------------

export type StepState = { id: IntakeCardId; done: boolean; required: boolean };

/**
 * Required steps come from the server checklist (location, ≥1 photo, attestation);
 * optional steps count as done once anything was confirmed in them.
 */
export function computeSteps(payload: IntakeDraftPayload, checklist: DraftChecklistStatus): StepState[] {
  const fields = payload.fields ?? {};
  const has = (keys: readonly string[]) => keys.some((k) => fields[k] !== undefined);
  const missing = new Set(checklist.missing);
  return [
    { id: "location", required: true, done: checklist.missingLocationFields.length === 0 && !missing.has("site.address_must_exclude_unit") },
    { id: "media", required: true, done: checklist.mediaCounts.photo > 0 },
    {
      id: "property",
      required: false,
      done:
        has(["living_area", "bedrooms_total", "bathrooms_total_integer", "furnishing_level", "balcony_direction", "main_door_direction", "furniture_items", "appliance_items"]) ||
        Boolean(payload.renovation_notes?.trim()),
    },
    {
      id: "terms",
      required: false,
      done: has(["list_price", "deposit_months", "advance_payment_months", "taxes_and_fees_included", "management_fee_vnd", "pet_policy", "parking_policy", "legal_status"]),
    },
    { id: "privacy", required: false, done: Boolean(payload.publication?.unit_precision) },
    { id: "review", required: true, done: payload.attestation?.rights_attested === true },
  ];
}

export function completenessPercent(steps: readonly StepState[]): number {
  if (!steps.length) return 0;
  return Math.round((steps.filter((s) => s.done).length / steps.length) * 100);
}

// ---------------------------------------------------------------------------
// Mira intake assistant (C3 `POST /api/intake/mira/turn`)
// ---------------------------------------------------------------------------

export const UNIT_MASK = "[unit]";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Masks the exact unit (as typed in the location card) anywhere in chat text.
 * Units of three or more characters are masked as substrings (`căn1615`, `#12a05`);
 * shorter ones only as whole tokens so ordinary numbers survive.
 */
export function redactExactUnit(text: string, unit: string | null | undefined): string {
  const u = (unit ?? "").trim();
  if (!u) return text;
  const pattern =
    u.length >= 3
      ? new RegExp(escapeRegExp(u), "gi")
      : new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(u)}(?![A-Za-z0-9])`, "gi");
  return text.replace(pattern, UNIT_MASK);
}

export type IntakeMiraTurnRequest = {
  draftId: string;
  locale: Locale;
  text: string;
  clientTurnId: string;
  conversationId?: string | null;
  /** Used only to mask the unit in `text`; never serialized. */
  unit?: string | null;
};

export type IntakeMiraTurnWire = {
  draft_id: string;
  locale: Locale;
  text: string;
  client_turn_id: string;
  conversation_id?: string;
  channel: "web";
};

export function toIntakeMiraTurnWire(req: IntakeMiraTurnRequest): IntakeMiraTurnWire {
  return {
    draft_id: req.draftId,
    locale: req.locale,
    text: redactExactUnit(req.text.trim(), req.unit).slice(0, 1000),
    client_turn_id: req.clientTurnId,
    ...(req.conversationId ? { conversation_id: req.conversationId } : {}),
    channel: "web",
  };
}

const FORM_CARDS = {
  location_unit: "location",
  pricing_terms: "terms",
  media_upload: "media",
  rights_attestation: "review",
  review_submit: "review",
} as const satisfies Record<import("@/lib/mira/skills/intake").IntakeCardKind, IntakeCardId>;

export type CaptureTopic = "walkthrough" | "photos" | "plan";

export type IntakeMiraResult =
  | {
      kind: "answered";
      conversationId: string | null;
      text: string;
      messagesRemaining: number | null;
      resting: boolean;
      fallback: boolean;
      /** `request_form_card` / `intake.card`: focus these direct cards. */
      cards: IntakeCardId[];
      /** `explain_capture`: show the locked capture guide. */
      guides: CaptureTopic[];
      /** `submit.confirm`: point the lister at the review card's submit button. */
      confirmSubmit: boolean;
    }
  | { kind: "unavailable" }
  | { kind: "quota_exhausted" }
  | { kind: "rate_limited" }
  | { kind: "unauthenticated" }
  | { kind: "network" }
  | { kind: "error"; code: string | null };

export function parseIntakeMiraResponse(status: number, body: Record<string, unknown> | null): IntakeMiraResult {
  if (status >= 200 && status < 300 && body?.ok === true) {
    const cards: IntakeCardId[] = [];
    const guides: CaptureTopic[] = [];
    let confirmSubmit = false;
    const effects = Array.isArray(body.effects) ? body.effects.slice(0, 12) : [];
    for (const raw of effects) {
      const e = asRecord(raw);
      if (!e) continue;
      const type = e.type;
      if (type === "intake.form_card" && typeof e.card_kind === "string" && Object.hasOwn(FORM_CARDS, e.card_kind)) {
        const card = FORM_CARDS[e.card_kind as keyof typeof FORM_CARDS];
        if (!cards.includes(card)) cards.push(card);
      } else if ((type === "request_form_card" || type === "intake.card" || type === "show_intake_card") && isIntakeCardId(e.card)) {
        if (!cards.includes(e.card)) cards.push(e.card);
      } else if ((type === "guide.card" || type === "explain_capture") && (e.topic === "walkthrough" || e.topic === "photos" || e.topic === "plan")) {
        if (!guides.includes(e.topic)) guides.push(e.topic);
      } else if (type === "submit.confirm") {
        confirmSubmit = true;
      }
    }
    return {
      kind: "answered",
      conversationId: str(body.conversation_id, 128),
      text: str(body.text, 4000) ?? "",
      messagesRemaining: nonNegInt(body.messages_remaining),
      resting: body.resting === true,
      fallback: body.status === "fallback" || body.gate_outcome === "fallback",
      cards,
      guides,
      confirmSubmit,
    };
  }
  const code = typeof body?.error === "string" ? body.error : null;
  if (status === 401 || code === "unauthenticated") return { kind: "unauthenticated" };
  if (code === "quota_exhausted") return { kind: "quota_exhausted" };
  if (status === 429 || code === "rate_limited") return { kind: "rate_limited" };
  // The skill is not deployed, switched off or out of budget: the cards carry on.
  if (status === 404 || status === 405 || status === 501 || status === 503 || code === "model_disabled" || code === "budget_exhausted") {
    return { kind: "unavailable" };
  }
  return { kind: "error", code };
}

export async function sendIntakeMiraTurn(
  req: IntakeMiraTurnRequest,
  fetcher: JsonFetcher = defaultJsonFetcher,
): Promise<IntakeMiraResult> {
  let res: JsonResponse;
  try {
    res = await fetcher("/api/intake/mira/turn", { method: "POST", body: toIntakeMiraTurnWire(req), timeoutMs: TURN_TIMEOUT_MS });
  } catch {
    return { kind: "network" };
  }
  return parseIntakeMiraResponse(res.status, res.body);
}

/** Fresh RFC 4122 v4 id (idempotency keys, turn ids). */
export function newUuid(): string {
  const c = globalThis.crypto;
  if (c && typeof c.randomUUID === "function") return c.randomUUID();
  const bytes = new Uint8Array(16);
  c.getRandomValues(bytes);
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * One stable submit idempotency key per draft, kept for the tab's lifetime so a
 * double tap, a retry after a dropped response or a reload replays the same submit.
 */
export function stableSubmitKey(draftId: string, storage: Pick<Storage, "getItem" | "setItem"> | null): string {
  const name = `mirasa:intake-submit:${draftId}`;
  try {
    const existing = storage?.getItem(name);
    if (existing && /^[0-9a-f-]{36}$/i.test(existing)) return existing;
  } catch {
    /* storage blocked */
  }
  const key = newUuid();
  try {
    storage?.setItem(name, key);
  } catch {
    /* storage blocked: the key still lives for this render tree */
  }
  return key;
}
