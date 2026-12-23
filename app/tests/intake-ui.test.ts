/**
 * PR3 Slice C5 gate (docs/APP_ARCHITECTURE_PLAN.md §5.4, §8.4; docs/INTAKE_UI.md):
 *
 * 1. Supply CTA → `/create` → `/r/<code>` → `/signin` keeps the referral code.
 * 2. Intake card builders produce bodies the C2 Zod schemas accept, and drive the
 *    real C2 handlers (draft, patch, submit, jobs) end to end with the model off.
 * 3. The resumable uploader drives the real C1 handlers over the memory storage
 *    driver, survives a dropped part and resumes a remembered session.
 * 4. The Mira intake panel never sends the exact unit.
 * 5. Every copy slice the pages ship is locked copy.
 */
import { createHash, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import copyJson from "../../contracts/copy.json";
import fieldsSeed from "../../contracts/listing-fields.seed.json";
import { handleIntakeDraftPost } from "@/app/api/intake/draft/handler";
import { handleIntakeDraftGet, handleIntakeDraftPatch } from "@/app/api/intake/draft/[draftId]/handler";
import { handleIntakeDraftSubmitPost } from "@/app/api/intake/draft/[draftId]/submit/handler";
import { handleIntakeJobsGet } from "@/app/api/intake/jobs/handler";
import { safeNextPath } from "@/app/api/referral/_lib/first-touch";
import { handleDraftAssetsGet } from "@/app/api/uploads/draft/[draftId]/handler";
import { handleMultipartAbortPost } from "@/app/api/uploads/multipart/abort/handler";
import { handleMultipartCompletePost } from "@/app/api/uploads/multipart/complete/handler";
import { handleMultipartCreatePost } from "@/app/api/uploads/multipart/create/handler";
import { handleMultipartSignPartPost } from "@/app/api/uploads/multipart/sign-part/handler";
import { handleReferralVisit } from "@/app/r/[code]/handler";
import {
  buildCreateLandingCopy,
  buildIntakeUiCopy,
  intentLabels,
  rightsNoticeDigest,
  rightsNoticeText,
  rightsNoticeVersion,
} from "@/components/intake/copy-slices";
import {
  buildAttestationPatch,
  buildPrivacyPatch,
  buildPropertyTermsPatch,
  buildSitePatch,
  buildSubmitBody,
  completenessPercent,
  computeSteps,
  createOrOpenDraft,
  ENUM_OPTIONS,
  fetchDraft,
  fetchJobs,
  JOB_STATUSES,
  LEASE_ONLY_FIELDS,
  locationFormFromPayload,
  parseFloor,
  parseIntakeMiraResponse,
  patchDraft,
  propertyTermsFormFromPayload,
  redactExactUnit,
  SALE_ONLY_FIELDS,
  sendIntakeMiraTurn,
  stableSubmitKey,
  submitDraft,
  toIntakeMiraTurnWire,
  UNIT_MASK,
  type JsonFetcher,
  type LocationForm,
  type PropertyTermsForm,
} from "@/components/intake/intake-client";
import {
  createHref,
  createSignInHref,
  intakeSignInHref,
  LEGACY_SUPPLY_CTA_DEFAULT,
  normalizeRefCode,
  resolveSupplyCtaHref,
} from "@/components/intake/supply-cta";
import {
  expectedPartBytes,
  mapUploadError,
  memorySessionStore,
  MultipartUpload,
  precheckFile,
  type UploadSnapshot,
  type UploadTransport,
} from "@/components/intake/upload-client";
import { safeSupplyHref } from "@/components/tour/TourStage";
import {
  IntakeDraftPatchSchema,
  IntakeSubmitRequestSchema,
  mergeDraftPayload,
} from "@/lib/intake/schema";
import type {
  IntakeAccountRecord,
  IntakeDraftRecord,
  IntakeMediaAssetRecord,
  IntakeStore,
  SubmitTourJobInput,
  TourJobSummaryRecord,
} from "@/lib/intake/store";
import { getListingPageConfig } from "@/lib/listings/config";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";
import { MemoryStorageDriver } from "@/lib/storage";
import { createDiskGuard, createInMemoryUploadStore, DEFAULT_DISK_SAFETY_FLOOR_BYTES, type UploadRouteOptions } from "@/lib/uploads";

const APP_ORIGIN = "https://mirasa.atumplatform.com";
const CODE = "MIRA-0123456789ABCDEF";
const UNIT = "12A05";

// ---------------------------------------------------------------------------
// 1. Referral survival: /p/[slug] → CTA → /create → /r/<code> → /signin
// ---------------------------------------------------------------------------

describe("supply CTA and referral survival", () => {
  it("flips the legacy default to /create and carries ref + lang", () => {
    expect(resolveSupplyCtaHref(LEGACY_SUPPLY_CTA_DEFAULT)).toBe("/create");
    expect(resolveSupplyCtaHref("", { ref: CODE })).toBe(`/create?ref=${CODE}`);
    expect(resolveSupplyCtaHref(undefined, { ref: CODE.toLowerCase(), locale: "en" })).toBe(`/create?ref=${CODE}&lang=en`);
    // The page's real config (no override) resolves to /create.
    const config = getListingPageConfig({} as NodeJS.ProcessEnv);
    expect(resolveSupplyCtaHref(config.supplyCtaUrl, { ref: CODE })).toBe(`/create?ref=${CODE}`);
  });

  it("honours an explicit MIRASA_SUPPLY_CTA_URL override and drops malformed codes", () => {
    const config = getListingPageConfig({ MIRASA_SUPPLY_CTA_URL: "https://zalo.me/mirasa" } as unknown as NodeJS.ProcessEnv);
    expect(resolveSupplyCtaHref(config.supplyCtaUrl, { ref: CODE })).toBe("https://zalo.me/mirasa");
    expect(resolveSupplyCtaHref("/#contact", { ref: CODE })).toBe("/#contact");
    expect(resolveSupplyCtaHref("/create?utm=x", { ref: CODE })).toBe(`/create?utm=x&ref=${CODE}`);
    expect(resolveSupplyCtaHref("/create?ref=MIRA-FFFFFFFFFFFFFFFF", { ref: CODE })).toBe("/create?ref=MIRA-FFFFFFFFFFFFFFFF");
    for (const bad of ["MIRA-123", "<script>", "MIRA-0123456789ABCDEF0", 42, null]) {
      expect(normalizeRefCode(bad)).toBeNull();
      expect(resolveSupplyCtaHref("", { ref: bad as string })).toBe("/create");
    }
  });

  it("framed HUD cta_click only navigates to a safe target", () => {
    expect(safeSupplyHref(`/create?ref=${CODE}`)).toBe(`/create?ref=${CODE}`);
    expect(safeSupplyHref("https://zalo.me/mirasa")).toBe("https://zalo.me/mirasa");
    for (const bad of ["javascript:alert(1)", "//evil.example", "/\\evil", "data:text/html,x", "", null, undefined]) {
      expect(safeSupplyHref(bad)).toBeNull();
    }
  });

  it("keeps the code from /create through /r/<code> to /signin?next=/create", () => {
    const start = createSignInHref({ ref: CODE, locale: "vi" });
    expect(start).toBe(`/r/${CODE}?next=%2Fcreate`);

    const res = handleReferralVisit(new Request(`${APP_ORIGIN}${start}`), CODE, { secret: "x".repeat(48), secure: false, now: 1_766_300_000_000 });
    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    const target = new URL(location, APP_ORIGIN);
    expect(target.pathname).toBe("/signin");
    expect(target.searchParams.get("mode")).toBe("signup");
    expect(target.searchParams.get("next")).toBe("/create");
    expect(safeNextPath(target.searchParams.get("next"))).toBe("/create");
    const cookies = res.headers.get("set-cookie") ?? "";
    expect(cookies).toContain(`mirasa_ft=v1.${CODE}.`);

    const en = createSignInHref({ ref: CODE, locale: "en" });
    const enRes = handleReferralVisit(new Request(`${APP_ORIGIN}${en}`), CODE, { secret: "x".repeat(48), secure: false });
    const enTarget = new URL(enRes.headers.get("location") ?? "", APP_ORIGIN);
    expect(enTarget.searchParams.get("next")).toBe("/create?lang=en");
    expect(enTarget.searchParams.get("lang")).toBe("en");
    expect(safeNextPath(enTarget.searchParams.get("next"))).toBe("/create?lang=en");
  });

  it("without a code goes straight to sign-up, and draft links return to the draft", () => {
    expect(createSignInHref({ locale: "vi" })).toBe("/signin?mode=signup&next=%2Fcreate");
    expect(createHref({ ref: CODE, locale: "en" })).toBe(`/create?ref=${CODE}&lang=en`);
    const id = randomUUID();
    const href = intakeSignInHref(id, "vi");
    expect(safeNextPath(new URL(href, APP_ORIGIN).searchParams.get("next"))).toBe(`/intake/${id}`);
  });
});

// ---------------------------------------------------------------------------
// 2. Card builders ↔ C2 schemas and real handlers
// ---------------------------------------------------------------------------

const LOCATION: LocationForm = {
  address: "Vinhomes Ocean Park, Gia Lâm",
  city: "Hà Nội",
  development: "Vinhomes Ocean Park",
  building: "Zurich 3",
  floor: "16",
  unit: UNIT,
};

function emptyTerms(): PropertyTermsForm {
  return propertyTermsFormFromPayload({});
}

describe("card builders match the C2 schemas", () => {
  it("location PATCH validates and round-trips, floor keeps letters", () => {
    const patch = buildSitePatch(LOCATION);
    expect(IntakeDraftPatchSchema.safeParse(patch).success).toBe(true);
    expect(patch.site?.floor).toBe(16);
    expect(parseFloor("16A")).toBe("16A");
    expect(parseFloor(" ")).toBeNull();
    const merged = mergeDraftPayload({}, patch);
    expect(locationFormFromPayload(merged)).toEqual(LOCATION);
    // Clearing a field sends null, which the server treats as removal.
    const cleared = mergeDraftPayload(merged, buildSitePatch({ ...LOCATION, city: "" }));
    expect(cleared.site?.city).toBeUndefined();
  });

  it("property + terms PATCH records confirmed, excluded and blank distinctly", () => {
    const form: PropertyTermsForm = {
      ...emptyTerms(),
      intent: "rent",
      list_price: "15.000.000",
      deposit_months: "1",
      advance_payment_months: "3",
      taxes_and_fees_included: "no",
      fee_responsibility_note: "Khách tự đóng phí quản lý",
      living_area: "74,6",
      bedrooms_total: "2",
      bathrooms_total_integer: "2",
      furnishing_level: "full",
      balcony_direction: "Southeast",
      pet_policy: "cats_only",
      foreigner_registration_supported: "yes",
      furniture_items: "Giường, Sofa; Bàn ăn",
      renovation_notes: "Đã sơn lại 2025",
    };
    const patch = buildPropertyTermsPatch(form);
    const parsed = IntakeDraftPatchSchema.safeParse(patch);
    expect(parsed.success).toBe(true);
    expect(patch.fields?.list_price).toEqual({ state: "confirmed", value: 15_000_000, currency: "VND", frequency: "Monthly" });
    expect(patch.fields?.taxes_and_fees_included).toEqual({ state: "excluded", value: false });
    expect(patch.fields?.foreigner_registration_supported).toEqual({ state: "confirmed", value: true });
    expect(patch.fields?.living_area).toEqual({ state: "confirmed", value: 74.6, units: "SquareMeters" });
    expect(patch.fields?.furniture_items).toEqual({ state: "confirmed", value: ["Giường", "Sofa", "Bàn ăn"] });
    expect(patch.fields?.management_fee_vnd).toBeNull(); // blank → unknown, never guessed
    expect(patch.fields?.parking_policy).toBeNull();

    const merged = mergeDraftPayload({}, patch);
    expect(merged.fields?.management_fee_vnd).toBeUndefined();
    const back = propertyTermsFormFromPayload(merged);
    expect(back).toMatchObject({
      intent: "rent",
      list_price: "15000000",
      taxes_and_fees_included: "no",
      living_area: "74.6",
      furniture_items: "Giường, Sofa, Bàn ăn",
      pet_policy: "cats_only",
    });
    // Rebuilding from the hydrated form is stable.
    expect(buildPropertyTermsPatch(back)).toEqual(patch);
  });

  it("switching to sale clears lease-only fields and sends a one-time price", () => {
    const lease = mergeDraftPayload({}, buildPropertyTermsPatch({ ...emptyTerms(), list_price: "9000000", deposit_months: "2" }));
    expect(lease.fields?.deposit_months).toBeDefined();
    const salePatch = buildPropertyTermsPatch({ ...propertyTermsFormFromPayload(lease), intent: "sale", list_price: "4.200.000.000", legal_status: "pink_book" });
    expect(IntakeDraftPatchSchema.safeParse(salePatch).success).toBe(true);
    const sale = mergeDraftPayload(lease, salePatch);
    expect(sale.intent).toBe("sale");
    expect(sale.property_type).toBe("Residential");
    for (const key of LEASE_ONLY_FIELDS) expect(sale.fields?.[key]).toBeUndefined();
    expect(sale.fields?.list_price).toMatchObject({ value: 4_200_000_000, frequency: "OneTime" });
    expect(sale.fields?.legal_status).toEqual({ state: "confirmed", value: "pink_book" });
  });

  it("privacy, attestation and submit bodies validate", () => {
    for (const p of ["exact", "floor_band", "hidden"] as const) {
      expect(IntakeDraftPatchSchema.safeParse(buildPrivacyPatch(p)).success).toBe(true);
    }
    const digest = "a".repeat(64);
    const attest = buildAttestationPatch({ attested: true, noticeVersion: "mirasa-copy/1:intake.review_card:vi", noticeDigest: digest });
    expect(IntakeDraftPatchSchema.safeParse(attest).success).toBe(true);
    expect(buildAttestationPatch({ attested: false, noticeDigest: digest })).toEqual({ attestation: { rights_attested: false } });
    const body = buildSubmitBody({ idempotencyKey: randomUUID(), rightsNoticeVersion: "v1", rightsNoticeDigest: digest });
    expect(IntakeSubmitRequestSchema.safeParse(body).success).toBe(true);
  });

  it("the stable submit key survives retries and falls back without storage", () => {
    const map = new Map<string, string>();
    const storage = { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v) };
    const a = stableSubmitKey("d1", storage);
    expect(a).toMatch(/^[0-9a-f-]{36}$/);
    expect(stableSubmitKey("d1", storage)).toBe(a);
    expect(stableSubmitKey("d2", storage)).not.toBe(a);
    const throwing = { getItem: () => { throw new Error("blocked"); }, setItem: () => { throw new Error("blocked"); } };
    expect(stableSubmitKey("d1", throwing)).toMatch(/^[0-9a-f-]{36}$/);
  });

  it("enum options and lease/sale applicability mirror the field registry and locked labels", () => {
    const fields = fieldsSeed.fields as Array<{ key: string; applies_to: string[]; enum_values: string[] | null }>;
    const byKey = new Map(fields.map((f) => [f.key, f]));
    for (const [key, values] of Object.entries(ENUM_OPTIONS)) {
      expect(byKey.get(key)?.enum_values).toEqual([...values]);
    }
    for (const key of LEASE_ONLY_FIELDS) expect(byKey.get(key)?.applies_to).toEqual(["lease"]);
    for (const key of SALE_ONLY_FIELDS) expect(byKey.get(key)?.applies_to).toEqual(["sale"]);
    for (const locale of ["vi", "en"] as const) {
      const copy = buildIntakeUiCopy(locale);
      for (const v of ENUM_OPTIONS.furnishing_level) expect(copy.enums.furnishing_level[v]).toBeTruthy();
      for (const v of ENUM_OPTIONS.balcony_direction) expect(copy.enums.direction[v]).toBeTruthy();
      for (const v of ENUM_OPTIONS.pet_policy) expect(copy.enums.pet_policy[v]).toBeTruthy();
      for (const v of ENUM_OPTIONS.parking_policy) expect(copy.enums.parking_policy[v]).toBeTruthy();
      for (const v of ENUM_OPTIONS.legal_status) expect(copy.enums.legal_status[v]).toBeTruthy();
    }
  });
});

// A minimal in-memory C2 store so the real handlers run without PostgreSQL.
function createFakeIntakeStore(account: IntakeAccountRecord, credits = 1) {
  const drafts = new Map<string, IntakeDraftRecord>();
  const assets: IntakeMediaAssetRecord[] = [];
  const jobs: TourJobSummaryRecord[] = [];
  const keys = new Map<string, string>();
  let available = credits;
  const now = () => new Date().toISOString();
  const store: IntakeStore = {
    async findAccountByAuthUserId() {
      return account;
    },
    async findAccountById(id) {
      return id === account.id ? account : null;
    },
    async getOrCreateOpenDraft(accountId, defaultPayload) {
      const open = [...drafts.values()].find((d) => d.accountId === accountId && d.status === "open");
      if (open) return open;
      const d: IntakeDraftRecord = { id: randomUUID(), accountId, status: "open", payloadJson: defaultPayload ?? {}, totalBytes: 0, createdAt: now(), updatedAt: now() };
      drafts.set(d.id, d);
      return d;
    },
    async getDraftWithAssets(id) {
      const d = drafts.get(id);
      return d ? { draft: d, assets: assets.filter((a) => a.draftId === id) } : null;
    },
    async updateDraftPayload({ draftId, payloadJson }) {
      const d = drafts.get(draftId);
      if (!d || d.status !== "open") return null;
      const next = { ...d, payloadJson, updatedAt: now() };
      drafts.set(draftId, next);
      return next;
    },
    async submitTourJob(input: SubmitTourJobInput) {
      const prior = keys.get(input.idempotencyKey);
      if (prior) {
        const job = jobs.find((j) => j.id === prior)!;
        return { outcome: "replayed", replayed: true, jobId: job.id, jobStatus: job.status, revision: 1, entitlementHoldId: job.entitlementHoldId, availableCredits: available };
      }
      if (available < 1) return { outcome: "insufficient_credits", replayed: false, jobId: null, jobStatus: null, revision: null, entitlementHoldId: null, availableCredits: available };
      available -= 1;
      const d = drafts.get(input.draftId)!;
      drafts.set(d.id, { ...d, status: "submitted" });
      const job: TourJobSummaryRecord = {
        id: randomUUID(),
        draftId: d.id,
        accountId: input.accountId,
        listingId: null,
        status: "submitted",
        revision: 1,
        entitlementHoldId: randomUUID(),
        frozenBundleSha256: input.frozenBundleSha256,
        rightsAttestedAt: now(),
        stateReason: null,
        acceptedAt: null,
        publishedAt: null,
        closedAt: null,
        createdAt: now(),
        updatedAt: now(),
      };
      jobs.push(job);
      keys.set(input.idempotencyKey, job.id);
      return { outcome: "submitted", replayed: false, jobId: job.id, jobStatus: "submitted", revision: 1, entitlementHoldId: job.entitlementHoldId, availableCredits: available };
    },
    async listJobsByAccount(accountId) {
      return jobs.filter((j) => j.accountId === accountId);
    },
  };
  const addPhoto = (draftId: string) => {
    const id = randomUUID();
    assets.push({
      id,
      draftId,
      accountId: account.id,
      kind: "photo",
      s3Key: `private/drafts/${draftId}/${id}.jpg`,
      originalFilename: "living.jpg",
      declaredMime: "image/jpeg",
      detectedMime: "image/jpeg",
      sizeBytes: 2048,
      sha256: createHash("sha256").update(id).digest("hex"),
      status: "uploaded",
      createdAt: now(),
      completedAt: now(),
    });
  };
  return { store, addPhoto, jobs };
}

/** A `JsonFetcher` that routes the browser client's calls into the real C2 handlers. */
function intakeFetcher(options: Parameters<typeof handleIntakeDraftPost>[1], log: Array<{ url: string; body: unknown }> = []): JsonFetcher {
  return async (url, init) => {
    log.push({ url, body: init.body });
    const request = new Request(`${APP_ORIGIN}${url}`, {
      method: init.method,
      headers: { origin: APP_ORIGIN, "content-type": "application/json" },
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
    });
    const draftMatch = /^\/api\/intake\/draft\/([^/]+)(\/submit)?$/.exec(url);
    let res: Response;
    if (url === "/api/intake/draft") res = await handleIntakeDraftPost(request, options);
    else if (url === "/api/intake/jobs") res = await handleIntakeJobsGet(request, options);
    else if (draftMatch && draftMatch[2]) res = await handleIntakeDraftSubmitPost(request, draftMatch[1], options);
    else if (draftMatch && init.method === "PATCH") res = await handleIntakeDraftPatch(request, draftMatch[1], options);
    else if (draftMatch) res = await handleIntakeDraftGet(request, draftMatch[1], options);
    else throw new Error(`unrouted ${url}`);
    return { status: res.status, body: (await res.json()) as Record<string, unknown> };
  };
}

describe("intake workspace ↔ real C2 handlers (model switched off)", () => {
  it("creates, autosaves, submits once and lists the job", async () => {
    const account: IntakeAccountRecord = { id: randomUUID(), status: "verified", role: "lister", listerKind: "broker" };
    const fake = createFakeIntakeStore(account);
    const log: Array<{ url: string; body: unknown }> = [];
    const fetcher = intakeFetcher({ store: fake.store, resolveSession: async () => ({ accountId: account.id }), allowedOrigins: [APP_ORIGIN] }, log);

    const created = await createOrOpenDraft(fetcher);
    expect(created.kind).toBe("ok");
    if (created.kind !== "ok") return;
    const draftId = created.data.draft.id;
    expect(created.data.draft.payload.publication?.unit_precision).toBe("floor_band");
    expect(computeSteps(created.data.draft.payload, created.data.checklist).find((s) => s.id === "location")?.done).toBe(false);

    for (const patch of [
      buildSitePatch(LOCATION),
      buildPropertyTermsPatch({ ...emptyTerms(), list_price: "15000000", taxes_and_fees_included: "no" }),
      buildPrivacyPatch("exact"),
    ]) {
      const res = await patchDraft(draftId, patch, fetcher);
      expect(res.kind).toBe("ok");
    }

    // Submit before any photo → checklist_incomplete with the missing list (the submit
    // tap itself is the explicit attestation, so only the photo is missing).
    const key = randomUUID();
    const early = await submitDraft(draftId, buildSubmitBody({ idempotencyKey: key }), fetcher);
    expect(early).toMatchObject({ kind: "error", code: "checklist_incomplete" });
    if (early.kind === "error") expect(early.details?.missing).toEqual(["media.photo"]);

    fake.addPhoto(draftId);
    const digest = await rightsNoticeDigest("vi");
    const attested = await patchDraft(draftId, buildAttestationPatch({ attested: true, noticeVersion: rightsNoticeVersion("vi"), noticeDigest: digest }), fetcher);
    expect(attested.kind).toBe("ok");
    const detail = await fetchDraft(draftId, fetcher);
    expect(detail.kind).toBe("ok");
    if (detail.kind !== "ok") return;
    expect(detail.data.checklist.readyToSubmit).toBe(true);
    expect(detail.data.assets).toHaveLength(1);
    const steps = computeSteps(detail.data.draft.payload, detail.data.checklist);
    expect(steps.filter((s) => s.required).every((s) => s.done)).toBe(true);
    expect(completenessPercent(steps)).toBe(83); // property left blank: optional

    const body = buildSubmitBody({ idempotencyKey: key, rightsNoticeVersion: rightsNoticeVersion("vi"), rightsNoticeDigest: digest });
    const first = await submitDraft(draftId, body, fetcher);
    expect(first).toMatchObject({ kind: "ok", data: { outcome: "submitted", job: { status: "submitted" }, availableCredits: 0 } });
    const again = await submitDraft(draftId, body, fetcher);
    expect(again).toMatchObject({ kind: "ok", data: { outcome: "replayed" } });
    expect(fake.jobs).toHaveLength(1);

    const jobs = await fetchJobs(fetcher);
    expect(jobs.kind).toBe("ok");
    if (jobs.kind === "ok") expect(jobs.data.map((j) => j.status)).toEqual(["submitted"]);

    // The unit is only ever in the location card's own PATCH.
    const carriers = log.filter((l) => JSON.stringify(l.body ?? "").includes(UNIT));
    expect(carriers).toHaveLength(1);
    expect(carriers[0].url).toBe(`/api/intake/draft/${draftId}`);
    expect((carriers[0].body as { site?: unknown }).site).toBeDefined();
  });

  it("maps refusals without throwing", async () => {
    const account: IntakeAccountRecord = { id: randomUUID(), status: "pending", role: "lister", listerKind: null };
    const fake = createFakeIntakeStore(account);
    const pending = intakeFetcher({ store: fake.store, resolveSession: async () => ({ accountId: account.id }), allowedOrigins: [APP_ORIGIN] });
    expect(await createOrOpenDraft(pending)).toEqual({ kind: "not_verified" });
    const anon = intakeFetcher({ store: fake.store, resolveSession: async () => null, allowedOrigins: [APP_ORIGIN] });
    expect(await fetchJobs(anon)).toEqual({ kind: "unauthenticated" });
    const down: JsonFetcher = async () => {
      throw new TypeError("Failed to fetch");
    };
    expect(await fetchDraft(randomUUID(), down)).toEqual({ kind: "network" });
  });

  it("job state labels exist for every C2 status in both locales", () => {
    for (const locale of ["vi", "en"] as const) {
      const states = buildCreateLandingCopy(locale).jobStates as Record<string, string>;
      for (const s of JOB_STATUSES) expect(states[s]).toBeTruthy();
    }
  });
});

// ---------------------------------------------------------------------------
// 3. Resumable uploader ↔ real C1 handlers
// ---------------------------------------------------------------------------

function jpegBytes(total: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(total).fill(0x2a);
  buf.set([0xff, 0xd8, 0xff, 0xe0], 0);
  buf.set(new TextEncoder().encode("JFIF\0"), 6);
  return buf;
}

function uploadHarness(limits: UploadRouteOptions["limits"] = { partSizeBytes: 64, maxPartSizeBytes: 64 }) {
  const store = createInMemoryUploadStore();
  const storage = new MemoryStorageDriver();
  const accountId = randomUUID();
  store.seedAccount({ id: accountId, status: "verified", role: "lister" });
  const draft = store.seedDraft({ accountId });
  const options: UploadRouteOptions = {
    store,
    storage,
    privateBucket: "mirasa-private",
    diskGuard: createDiskGuard({
      volumePath: "/mnt/minio",
      floorBytes: DEFAULT_DISK_SAFETY_FLOOR_BYTES,
      statProvider: async () => ({ bsize: 4096, bavail: Math.floor((100 * 1024 ** 3) / 4096) }),
    }),
    rateLimitExecutor: createInMemoryRateLimitExecutor(),
    allowedOrigins: [APP_ORIGIN],
    resolveSession: async () => ({ accountId }),
    limits,
  };
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  let dropNext = 0;
  const transport: UploadTransport = {
    async postJson(url, body) {
      calls.push({ url, body: body as Record<string, unknown> });
      const req = new Request(`${APP_ORIGIN}${url}`, { method: "POST", headers: { origin: APP_ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
      const handler =
        url.endsWith("/create") ? handleMultipartCreatePost : url.endsWith("/sign-part") ? handleMultipartSignPartPost : url.endsWith("/complete") ? handleMultipartCompletePost : handleMultipartAbortPost;
      const res = await handler(req, options);
      return { status: res.status, body: (await res.json()) as Record<string, unknown> };
    },
    async putPart(url, headers, blob, onProgress) {
      if (dropNext > 0) {
        dropNext -= 1;
        return { status: 0, etag: null }; // the connection dropped mid-part
      }
      const u = new URL(url);
      const bytes = Buffer.from(await blob.arrayBuffer());
      expect(headers["Content-Length"]).toBe(String(bytes.byteLength));
      const { etag } = storage.uploadPartSync(u.searchParams.get("uploadId")!, Number(u.searchParams.get("partNumber")), bytes);
      onProgress(bytes.byteLength);
      return { status: 200, etag };
    },
  };
  return { options, storage, draftId: draft.id, transport, calls, drop: (n: number) => (dropNext = n) };
}

function asFile(bytes: Uint8Array<ArrayBuffer>, name: string, lastModified = 1): File {
  return new File([bytes], name, { type: "image/jpeg", lastModified });
}

describe("resumable uploader ↔ real C1 handlers", () => {
  it("uploads a 3-part photo, retries a dropped part and completes", async () => {
    const h = uploadHarness();
    h.drop(1);
    const snapshots: UploadSnapshot[] = [];
    const upload = new MultipartUpload({
      draftId: h.draftId,
      file: asFile(jpegBytes(150), "Phòng khách.JPG"),
      kind: "photo",
      transport: h.transport,
      concurrency: 1,
      sleep: async () => {},
      onChange: (s) => snapshots.push(s),
    });
    await upload.start();
    expect(upload.state).toMatchObject({ phase: "done", percent: 100, error: null });
    expect(snapshots.some((s) => s.phase === "uploading" && s.percent > 0 && s.percent < 100)).toBe(true);

    const create = h.calls.find((c) => c.url.endsWith("/create"))!;
    expect(create.body).toEqual({ draftId: h.draftId, kind: "photo", filename: "Phòng khách.JPG", contentType: "image/jpeg", sizeBytes: 150 });
    const signs = h.calls.filter((c) => c.url.endsWith("/sign-part"));
    expect(signs.map((s) => [s.body.partNumber, s.body.contentLength])).toEqual([
      [1, 64],
      [1, 64], // re-signed after the drop
      [2, 64],
      [3, 22],
    ]);
    const complete = h.calls.find((c) => c.url.endsWith("/complete"))!;
    expect((complete.body.parts as Array<{ partNumber: number }>).map((p) => p.partNumber)).toEqual([1, 2, 3]);

    const list = await handleDraftAssetsGet(new Request(`${APP_ORIGIN}/api/uploads/draft/${h.draftId}`), h.draftId, h.options);
    const listed = (await list.json()) as { assets: Array<{ status: string; sizeBytes: number }> };
    expect(listed.assets).toEqual([expect.objectContaining({ status: "uploaded", sizeBytes: 150 })]);
  });

  it("resumes a remembered session after a reload without re-sending finished parts", async () => {
    const h = uploadHarness();
    const sessions = memorySessionStore();
    const file = asFile(jpegBytes(150), "bep.jpg", 42);
    const first = new MultipartUpload({ draftId: h.draftId, file, kind: "photo", transport: h.transport, sessions, concurrency: 1, maxAttempts: 1, sleep: async () => {} });
    // Part 1 succeeds, then the link drops for good.
    const origPut = h.transport.putPart;
    let puts = 0;
    h.transport.putPart = async (...args) => (++puts > 1 ? { status: 0, etag: null } : origPut(...args));
    await first.start();
    expect(first.state).toMatchObject({ phase: "failed", error: "network" });
    h.transport.putPart = origPut;

    // A fresh instance (page reload) for the same file picks the session up.
    const before = h.calls.filter((c) => c.url.endsWith("/create")).length;
    const mark = h.calls.length;
    const second = new MultipartUpload({ draftId: h.draftId, file, kind: "photo", transport: h.transport, sessions, concurrency: 1, sleep: async () => {} });
    await second.start();
    expect(second.state.phase).toBe("done");
    expect(h.calls.filter((c) => c.url.endsWith("/create")).length).toBe(before);
    const lateSigns = h.calls.slice(mark).filter((c) => c.url.endsWith("/sign-part")).map((c) => c.body.partNumber);
    expect(lateSigns).toEqual([2, 3]);
  });

  it("cancel aborts the server session", async () => {
    const h = uploadHarness();
    const upload = new MultipartUpload({ draftId: h.draftId, file: asFile(jpegBytes(150), "a.jpg"), kind: "photo", transport: h.transport, concurrency: 1, sleep: async () => {} });
    h.transport.putPart = async (_u, _h, _b, _p, signal) =>
      new Promise((_, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError"))));
    const running = upload.start();
    await new Promise((r) => setTimeout(r, 10));
    await upload.cancel();
    await running;
    expect(upload.state.phase).toBe("cancelled");
    const abort = h.calls.find((c) => c.url.endsWith("/abort"));
    expect(abort?.body).toMatchObject({ draftId: h.draftId, assetId: expect.any(String), uploadId: expect.any(String) });
  });

  it("refuses wrong types and oversize files before any request and maps server codes", async () => {
    expect(precheckFile({ name: "plan.exe", size: 10 }, "document")).toBe("unsupported_type");
    expect(precheckFile({ name: "walk.mp4", size: 10 }, "photo")).toBe("unsupported_type");
    expect(precheckFile({ name: "walk.mp4", size: 801 * 1024 * 1024 }, "video")).toBe("too_large");
    expect(precheckFile({ name: "plan.DWG", size: 10 }, "document")).toBeNull();
    expect(mapUploadError(400, "invalid_file_signature")).toBe("unsupported_type");
    expect(mapUploadError(413, "draft_size_exceeded")).toBe("draft_full");
    expect(mapUploadError(409, "kind_limit_exceeded")).toBe("kind_limit");
    expect(mapUploadError(429, null)).toBe("rate_limited");
    expect(mapUploadError(503, "storage_unavailable")).toBe("network");
    expect(expectedPartBytes(150, 64, 3)).toBe(22);
    expect(expectedPartBytes(128, 64, 2)).toBe(64);

    // A server-side refusal (spoofed content) surfaces as a final error, not a retry loop.
    const h = uploadHarness();
    const spoof = new File([new TextEncoder().encode("<!DOCTYPE html><script>1</script>")], "x.jpg", { type: "image/jpeg" });
    const upload = new MultipartUpload({ draftId: h.draftId, file: spoof, kind: "photo", transport: h.transport, sleep: async () => {} });
    await upload.start();
    expect(upload.state).toMatchObject({ phase: "failed", error: "unsupported_type" });
  });
});

// ---------------------------------------------------------------------------
// 4. Mira intake panel: zero exact-unit leakage
// ---------------------------------------------------------------------------

describe("IntakeMiraPanel requests never carry the exact unit", () => {
  it("masks the unit in every spelling and sends no site fields", () => {
    for (const text of [`Căn ${UNIT} tầng 12`, `căn${UNIT.toLowerCase()} nhé`, `#${UNIT}`, `${UNIT}`]) {
      const wire = toIntakeMiraTurnWire({ draftId: randomUUID(), locale: "vi", text, clientTurnId: randomUUID(), unit: UNIT });
      const json = JSON.stringify(wire);
      expect(json.toLowerCase()).not.toContain(UNIT.toLowerCase());
      expect(wire.text).toContain(UNIT_MASK);
      expect(Object.keys(wire).sort()).toEqual(["channel", "client_turn_id", "draft_id", "locale", "text"]);
    }
    // Short units are masked only as whole tokens so prices and counts survive.
    expect(redactExactUnit("Căn 7, giá 17 triệu", "7")).toBe(`Căn ${UNIT_MASK}, giá 17 triệu`);
    expect(redactExactUnit("no unit", "")).toBe("no unit");
  });

  it("captured requests from sendIntakeMiraTurn contain no unit, and effects focus cards", async () => {
    const seen: string[] = [];
    const fetcher: JsonFetcher = async (url, init) => {
      seen.push(url, JSON.stringify(init.body));
      return {
        status: 200,
        body: {
          ok: true,
          conversation_id: "c1",
          text: "Bạn điền giúp vị trí căn hộ nhé.",
          messages_remaining: 7,
          effects: [
            { type: "request_form_card", card: "location" },
            { type: "intake.card", card: "bogus" },
            { type: "guide.card", topic: "walkthrough" },
          ],
        },
      };
    };
    const res = await sendIntakeMiraTurn({ draftId: randomUUID(), locale: "vi", text: `Mã căn của tôi là ${UNIT}`, clientTurnId: randomUUID(), unit: UNIT }, fetcher);
    expect(seen.join("\n")).not.toContain(UNIT);
    expect(seen[0]).toBe("/api/intake/mira/turn");
    expect(res).toMatchObject({ kind: "answered", messagesRemaining: 7, cards: ["location"], guides: ["walkthrough"] });
  });

  it("degrades to the direct cards when the skill is off, missing or offline", async () => {
    expect(parseIntakeMiraResponse(404, null)).toEqual({ kind: "unavailable" });
    expect(parseIntakeMiraResponse(503, { ok: false, error: "budget_exhausted" })).toEqual({ kind: "unavailable" });
    expect(parseIntakeMiraResponse(402, { ok: false, error: "quota_exhausted" })).toEqual({ kind: "quota_exhausted" });
    expect(parseIntakeMiraResponse(429, { ok: false })).toEqual({ kind: "rate_limited" });
    const offline: JsonFetcher = async () => {
      throw new TypeError("offline");
    };
    expect(await sendIntakeMiraTurn({ draftId: "d", locale: "en", text: "hi", clientTurnId: "t" }, offline)).toEqual({ kind: "network" });
  });
});

// ---------------------------------------------------------------------------
// 5. Locked copy only
// ---------------------------------------------------------------------------

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (value && typeof value === "object") for (const v of Object.values(value)) collectStrings(v, out);
  return out;
}

describe("copy slices are locked copy", () => {
  it("every shipped string comes from contracts/copy.json or the field registry", () => {
    const fields = fieldsSeed.fields as Array<{ label_vi: string; label_en: string }>;
    for (const locale of ["vi", "en"] as const) {
      const locked = new Set([
        ...collectStrings(copyJson.locales[locale]),
        ...fields.map((f) => (locale === "vi" ? f.label_vi : f.label_en)),
      ]);
      const uiCopy = buildIntakeUiCopy(locale);
      for (const s of [...collectStrings(uiCopy), ...collectStrings(buildCreateLandingCopy(locale))]) {
        expect(locked.has(s), `${locale}: "${s}" is not locked copy`).toBe(true);
      }
      expect(uiCopy.intake.status.saved).toBe(copyJson.locales[locale].intake.status.saved);
      expect(uiCopy.intake.submit.active_job_error).toBe(copyJson.locales[locale].intake.submit.active_job_error);
    }
    expect(intentLabels("vi")).toEqual({ legend: "Hình thức giao dịch", rent: "Cho thuê", sale: "Cần bán" });
    expect(intentLabels("en")).toEqual({ legend: "Listing type", rent: "For rent", sale: "For sale" });
  });

  it("the attestation digest covers exactly the text the review card shows", async () => {
    const digest = await rightsNoticeDigest("vi");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    expect(digest).toBe(createHash("sha256").update(rightsNoticeText("vi")).digest("hex"));
    expect(rightsNoticeText("vi")).toContain(copyJson.locales.vi.intake.review_card.consent_retention_notice);
    expect(await rightsNoticeDigest("en")).not.toBe(digest);
    expect(rightsNoticeVersion("en").length).toBeLessThanOrEqual(64);
  });
});
