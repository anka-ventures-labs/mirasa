/**
 * Managing one listing from `/account` (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §4.4-4.5).
 *
 * Every call is one session-bound function of migrations 018 and 020 under `mirasa_app`.
 * PostgreSQL resolves the account from the session token and decides what it may see and do.
 * The token is a credential: bound as a parameter, never logged.
 */
import { hasSqlState, REQUEST_REJECTED, RESOURCE_CONFLICT, RESOURCE_NOT_FOUND, SESSION_INVALID } from "@/lib/auth/session-rpc";
import { query } from "@/lib/db/pool";
import type { ListingPageConfig } from "@/lib/listings/config";
import { buildPageModel, type PageModel } from "@/lib/listings/page-model";
import { toPublicDossier } from "@/lib/listings/privacy";
import { listingV1, type Locale, type UnitPrecision } from "@/lib/listings/schema";
import { SHORT_ID_RE } from "@/lib/listings/slug";
import { buildListingView, factOptionLabels, type ListingView } from "@/lib/listings/view-model";
import { detectPiiOrUnitLeak } from "@/lib/turn/redact";
import type { Lifecycle, Visibility } from "./listing-state";

export interface ListingState {
  listing_id: string;
  /** Not the one asked for when the listing has since been given a new link. */
  short_id: string;
  slug: string;
  lifecycle: Lifecycle;
  visibility: Visibility;
  owner_paused: boolean;
  revision: number;
  expires_at: string | null;
}

export const EDITABLE_ENUMS = ["furnishing_level", "pet_policy", "parking_policy"] as const;
export type EditableField =
  | (typeof EDITABLE_ENUMS)[number]
  | "list_price" | "deposit_months" | "advance_payment_months" | "availability_date" | "taxes_and_fees_included" | "fee_responsibility_note";

export interface ManagedListing extends ListingState {
  title: string;
  property_id: string;
  transaction_type: "lease" | "sale";
  visibility_ceiling: Visibility | null;
  unit_precision: UnitPrecision;
  availability_hold: "rented" | "sold" | null;
  published_at: string | null;
  modification_timestamp: string;
  expired: boolean;
  /** `/p/<slug>` while a visitor can open it, otherwise null. */
  share_path: string | null;
  /** The current address has been public, so making it unlisted replaces it. */
  link_will_change: boolean;
  is_lister: boolean;
  is_agent: boolean;
  is_owner: boolean;
  can_relist: boolean;
  lead_count: number;
  open_question_count: number;
  list_price: number | null;
  /** Null for people who do not work the listing. */
  facts: Partial<Record<EditableField, { state: "confirmed" | "excluded" | "unknown" | "withheld"; value: unknown }>> | null;
  questions: Array<{
    kind: "question" | "field_request";
    question_id: string | null;
    field_key: string | null;
    question_text: string | null;
    asker_count: number | null;
    first_asked_at: string | null;
  }> | null;
}

/** Null for everything the session may not see, with no reason given. */
async function readOwn<T extends object>(sql: string, params: unknown[]): Promise<T | null> {
  try {
    return (await query<T>(sql, params)).rows[0] ?? null;
  } catch (error) {
    if (hasSqlState(error, RESOURCE_NOT_FOUND) || hasSqlState(error, SESSION_INVALID)) return null;
    throw error;
  }
}

export async function loadManagedListing(sessionToken: string, shortId: string): Promise<ManagedListing | null> {
  if (!SHORT_ID_RE.test(shortId)) return null;
  const row = await readOwn<{ listing: ManagedListing }>(
    "SELECT public.account_get_listing_manage($1::text, $2::text) AS listing", [sessionToken, shortId]);
  return row?.listing ?? null;
}

export interface ListingPreview extends ListingState {
  title: string;
  /** Null while the home has no tour to build a page from. */
  page: { view: ListingView; model: PageModel; poster: string | null } | null;
}

export const stillPath = (shortId: string, still: string) => `/api/account/listings/${shortId}/media/${still}`;

/**
 * The listing as its page would show it. Pictures come from the session-checked route, and
 * nothing here names the public media route: not the tour, not the video, not the media key
 * (OD-E3).
 */
export async function loadListingPreview(
  sessionToken: string,
  shortId: string,
  locale: Locale,
  config: Pick<ListingPageConfig, "assetBase" | "toursOrigin">,
): Promise<ListingPreview | null> {
  if (!SHORT_ID_RE.test(shortId)) return null;
  const row = await readOwn<{ preview: ListingState & { title: string; unit_precision: UnitPrecision; dossier: unknown } }>(
    "SELECT public.account_get_listing_preview($1::text, $2::text) AS preview", [sessionToken, shortId]);
  if (!row) return null;
  const { dossier: raw, unit_precision: precision, ...state } = row.preview;
  const parsed = listingV1.safeParse(raw);
  if (!parsed.success) {
    if (raw !== null) console.error("[account] stored listing cannot be previewed");
    return { ...state, page: null };
  }
  const dossier = toPublicDossier(parsed.data, precision);
  const full = buildListingView(dossier, locale, config);
  const poster = full.tour?.poster ? stillPath(state.short_id, "poster") : null;
  const view: ListingView = {
    ...full,
    tour: null,
    video: null,
    photos: full.photos.filter((p) => /^[0-9a-f]{64}$/.test(p.id)).map((p) => ({ ...p, src: stillPath(state.short_id, p.id) })),
  };
  return { ...state, page: { view, model: buildPageModel(dossier, view), poster } };
}

/** Where one photograph of the listing is stored. */
export async function findListingStill(sessionToken: string, shortId: string, still: string) {
  if (!SHORT_ID_RE.test(shortId) || !/^(?:[0-9a-f]{64}|poster)$/.test(still)) return null;
  return readOwn<{ property_id: string; bundle_sha256: string; path: string }>(
    "SELECT * FROM public.account_get_listing_still($1::text, $2::text, $3::text)", [sessionToken, shortId, still]);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export type FactsPatch = Partial<{
  list_price: number;
  deposit_months: number | null;
  advance_payment_months: number | null;
  availability_date: string | null;
  furnishing_level: string | null;
  pet_policy: string | null;
  parking_policy: string | null;
  taxes_and_fees_included: boolean | null;
  fee_responsibility_note: { vi: string; en: string } | null;
}>;

export type ListingCommand =
  | { action: "transition"; to: "active" | "under_offer" | "paused" | "rented" | "sold" | "archived"; revision: number; confirm: boolean }
  | { action: "visibility"; visibility: Visibility; revision: number }
  | { action: "facts"; patch: FactsPatch; revision: number }
  | { action: "renew"; revision: number }
  | { action: "release_hold"; revision: number }
  | { action: "relist"; transaction_type: "lease" | "sale"; title: string; list_price: number; confirm_available: boolean };

export type ListingCommandResult =
  | { ok: true; short_id: string; slug: string; revision: number; expires_at: string | null; link_replaced: boolean }
  | { ok: false; status: 400 | 401 | 404 | 409; error: string };

function commandFailure(error: unknown): ListingCommandResult {
  if (hasSqlState(error, SESSION_INVALID)) return { ok: false, status: 401, error: "signin_required" };
  if (hasSqlState(error, RESOURCE_NOT_FOUND)) return { ok: false, status: 404, error: "not_found" };
  // Somebody published a new version or a new address in between.
  if (hasSqlState(error, "MR003") || hasSqlState(error, "MR006")) return { ok: false, status: 409, error: "listing_changed" };
  const code = error instanceof Error && /^[a-z_]{1,64}$/.test(error.message) ? error.message : "invalid_request";
  if (hasSqlState(error, RESOURCE_CONFLICT)) return { ok: false, status: 409, error: code };
  if (hasSqlState(error, REQUEST_REJECTED)) return { ok: false, status: 400, error: code };
  throw error;
}

/** A choice goes to the page with its locked wording in both languages, never as a raw key. */
function wordPatch(patch: FactsPatch): Record<string, unknown> | null {
  const out: Record<string, unknown> = { ...patch };
  for (const key of EDITABLE_ENUMS) {
    const value = patch[key];
    if (typeof value !== "string") continue;
    const [vi, en] = [factOptionLabels(key, "vi")?.[value], factOptionLabels(key, "en")?.[value]];
    if (typeof vi !== "string" || typeof en !== "string") return null;
    out[key] = { value, display: { vi, en } };
  }
  return out;
}

export async function runListingCommand(sessionToken: string, shortId: string, command: ListingCommand): Promise<ListingCommandResult> {
  const missing: ListingCommandResult = { ok: false, status: 404, error: "not_found" };
  try {
    const listing = await loadManagedListing(sessionToken, shortId);
    if (!listing) return missing;
    const id = listing.listing_id;
    const call = async (sql: string, params: unknown[]): Promise<ListingCommandResult> => {
      const res = await query<{ state: ListingState & { link_replaced?: boolean } }>(`SELECT ${sql} AS state`, [sessionToken, id, ...params]);
      const s = res.rows[0]!.state;
      return { ok: true, short_id: s.short_id, slug: s.slug, revision: s.revision, expires_at: s.expires_at, link_replaced: s.link_replaced === true };
    };
    switch (command.action) {
      case "transition":
        return await call("public.listing_transition($1::text, $2::uuid, $3::text, $4::integer, $5::boolean)",
          [command.to, command.revision, command.confirm]);
      case "visibility":
        return await call("public.listing_set_visibility($1::text, $2::uuid, $3::text, $4::integer)", [command.visibility, command.revision]);
      case "renew":
        return await call("public.account_renew_listing($1::text, $2::uuid, $3::integer)", [command.revision]);
      case "facts": {
        // PostgreSQL refuses contact details and the home's own number; this catches more forms.
        const note = command.patch.fee_responsibility_note;
        if (note && detectPiiOrUnitLeak(`${note.vi}\n${note.en}`, []).length) return { ok: false, status: 400, error: "private_answer_content" };
        const patch = wordPatch(command.patch);
        if (!patch) return { ok: false, status: 400, error: "invalid_enum_value" };
        return await call("public.account_update_listing_facts($1::text, $2::uuid, $3::integer, $4::jsonb)", [command.revision, JSON.stringify(patch)]);
      }
      case "release_hold":
        return await call("public.listing_release_hold($1::text, $2::uuid, $3::integer)", [command.revision]);
      case "relist": {
        const res = await query<{ slug: string; revision: number }>(
          "SELECT slug, revision FROM public.listing_create_from_property($1::text, $2::uuid, $3::text, $4::text, $5::numeric, $6::boolean)",
          [sessionToken, listing.property_id, command.transaction_type, command.title, command.list_price, command.confirm_available]);
        const { slug, revision } = res.rows[0]!;
        return { ok: true, short_id: slug.split("-").at(-1)!, slug, revision, expires_at: null, link_replaced: false };
      }
    }
  } catch (error) {
    return commandFailure(error);
  }
}
