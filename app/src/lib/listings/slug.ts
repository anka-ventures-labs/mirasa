/**
 * Opaque public slugs (docs/DOMAIN_AND_ATUM_ARCHITECTURE.md §2.2, §2.4).
 *
 *   can-ho-2pn-vinhomes-ocean-park-k7m4x9p2qd
 *   <type>-<bedrooms>pn-<site>-<short ID>
 *
 * The short ID is the identity: 50 random bits, stored in `listings.short_id`. The rest is
 * decoration and may only say what the page itself says at any precision. It never names
 * the unit, stack, floor or address. Migration 016 checks the same rules again.
 */
import { randomBytes } from "node:crypto";
import type { UnitPrecision } from "./schema";

/** Lowercase Crockford base32: no i, l, o or u. */
const ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
const SHORT_ID_LENGTH = 10;
const MAX_SLUG_LENGTH = 63;

export const SHORT_ID_RE = /^[0-9a-hjkmnp-tv-z]{10}$/;

/** The same expression as `public.slug__parts`. Groups: type, bedrooms, site, short ID. */
export const GENERATED_SLUG_RE =
  /^(can-ho|nha-pho|nha-rieng|nha)(?:-([0-9]{1,2}pn))?(?:-([a-z0-9]+(?:-[a-z0-9]+)*))?-([0-9a-hjkmnp-tv-z]{10})$/;

/** `reserved_slugs` in migration 016. A test compares the two lists. */
export const RESERVED_SLUGS: ReadonlySet<string> = new Set([
  "_fixture", "new", "edit", "admin", "api", "media", "thue", "ban", "toa-nha", "account",
  "signin", "create", "privacy", "terms", "reply", "tours", "atum", "sitemap", "robots",
]);

const TYPE_WORDS: Record<string, string> = {
  Apartment: "can-ho",
  Condominium: "can-ho",
  Townhouse: "nha-pho",
  SingleFamilyResidence: "nha-rieng",
};

export class SlugPrivacyError extends Error {
  constructor() {
    super("The slug would reveal private or reserved text");
    this.name = "SlugPrivacyError";
  }
}

/** 50 bits from the CSPRNG. 32 symbols divide a byte evenly, so there is no bias. */
export function generateShortId(): string {
  return Array.from(randomBytes(SHORT_ID_LENGTH), (byte) => ALPHABET[byte & 31]).join("");
}

/** ASCII words of a Vietnamese name: `Gia Lâm` becomes `gia-lam`. */
export function slugifyName(value: string): string {
  return value
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/đ/gi, "d")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
}

/**
 * What must not appear in a slug, given raw private values: each value as a whole, and
 * every word of it that contains a digit (unit parts, street and floor numbers). Plain
 * words are left out, because an address normally repeats the public name of the site.
 */
function forbiddenTokens(privateTokens: readonly (string | number | null | undefined)[]): string[] {
  const out = new Set<string>();
  for (const raw of privateTokens) {
    const value = String(raw ?? "").trim();
    if (!value) continue;
    out.add(slugifyName(value));
    // With and without accents: `số12` holds `12` for the database and `so12` here.
    for (const word of [...slugifyName(value).split("-"), ...value.toLowerCase().split(/[^a-z0-9]+/)]) {
      if (/\d/.test(word)) out.add(word);
    }
  }
  out.delete("");
  return [...out];
}

/** Three characters or more must not occur anywhere, not even by chance in the short ID. */
function reveals(slug: string, tokens: readonly string[]): boolean {
  return tokens.some((t) => (t.length >= 3 && slug.includes(t)) || `-${slug}-`.includes(`-${t}-`));
}

/** Cut at a word boundary where there is one. */
function truncateWords(value: string, max: number): string {
  if (value.length <= max) return value;
  const cut = value.slice(0, max + 1);
  const end = cut.lastIndexOf("-");
  return (end > 0 ? cut.slice(0, end) : value.slice(0, max)).replace(/-+$/, "");
}

export interface OpaqueSlugInput {
  propertySubType?: string | null;
  bedrooms?: number | null;
  /** Public name or slug of the development. Never used at `hidden` precision. */
  siteSlug?: string | null;
  unitPrecision: UnitPrecision;
  /** Omit it to get a fresh one. */
  shortId?: string;
  /** Raw values from `property_private`, plus the floor. */
  privateTokens: readonly (string | number | null | undefined)[];
}

/**
 * Build a slug. Decoration that would name something private is dropped, first the site,
 * then the bedrooms. Throws `SlugPrivacyError` if a given short ID itself does.
 */
export function generateOpaqueSlug(input: OpaqueSlugInput): string {
  if (input.shortId !== undefined && !SHORT_ID_RE.test(input.shortId)) {
    throw new Error("Invalid short ID");
  }
  const tokens = forbiddenTokens(input.privateTokens);
  const type = TYPE_WORDS[input.propertySubType ?? ""] ?? "nha";
  const beds = input.bedrooms;
  const withBeds =
    typeof beds === "number" && Number.isInteger(beds) && beds > 0 && beds < 100 ? `${type}-${beds}pn` : type;
  const site =
    input.unitPrecision === "hidden"
      ? ""
      : truncateWords(slugifyName(input.siteSlug ?? ""), MAX_SLUG_LENGTH - withBeds.length - SHORT_ID_LENGTH - 2);
  const decorations = [...(site ? [`${withBeds}-${site}`] : []), withBeds, type];

  // A fresh ID contains a private token by chance about once in ten thousand times.
  for (let attempt = 0; attempt < (input.shortId ? 1 : 20); attempt += 1) {
    const shortId = input.shortId ?? generateShortId();
    for (const decoration of decorations) {
      const slug = `${decoration}-${shortId}`;
      if (GENERATED_SLUG_RE.test(slug) && !RESERVED_SLUGS.has(slug) && !reveals(slug, tokens)) return slug;
    }
  }
  throw new SlugPrivacyError();
}

/** The listing number a visitor can quote: the short ID. A name from before short IDs may hold a unit, so it has none. */
export function listingCode(slug: string): string | null {
  return GENERATED_SLUG_RE.exec(slug)?.[4]?.toUpperCase() ?? null;
}
