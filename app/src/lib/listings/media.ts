/**
 * Bundle media URL derivation (§2.5). Storage keys stay server-side; public URLs are
 * `<assetBase>/tours/<asset_key>/<bundle_sha256>/<media path>`. The asset key is random and
 * changes when a listing's identity is rotated; fixtures have none and use the listing key.
 */
import type { ListingV1, Locale, MediaEntry } from "./schema";

const TRAILING_SLASH_RE = /\/+$/;
const LEADING_SLASH_RE = /^\/+/;
const SAFE_MEDIA_PATH_RE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9_./-]+$/;
const PHOTO_PATH_ID_RE = /photos\/([0-9a-f]{64})\.jpg$/;
const HTTPS_URL_RE = /^https:\/\//i;
const RENDER_IMAGE_RE = /\/(?:poster|tour-still|og)\.(?:jpe?g|png|webp|avif)$/i;

function joinBase(base: string, rest: string): string {
  return `${base.replace(TRAILING_SLASH_RE, "")}/${rest.replace(LEADING_SLASH_RE, "")}`;
}

export function bundlePrefix(dossier: ListingV1, assetBase: string): string | null {
  if (!dossier.tour) return null;
  return joinBase(assetBase, `tours/${dossier.tour.asset_key ?? dossier.listing_key}/${dossier.tour.bundle_sha256}`);
}

export function bundleUrl(dossier: ListingV1, assetBase: string, path: string): string | null {
  const prefix = bundlePrefix(dossier, assetBase);
  if (!prefix) return null;
  if (!SAFE_MEDIA_PATH_RE.test(path)) return null;
  return joinBase(prefix, path);
}

export function ogImageUrl(dossier: ListingV1, assetBase: string): string | null {
  return bundleUrl(dossier, assetBase, "og.jpg");
}

export function posterUrl(dossier: ListingV1, assetBase: string): string | null {
  return bundleUrl(dossier, assetBase, "poster.jpg");
}

/** A picture taken inside the tour, or null. The poster is a real photo and never stands in for it. */
export function stillUrl(dossier: ListingV1, assetBase: string): string | null {
  return dossier.tour?.still ? bundleUrl(dossier, assetBase, dossier.tour.still) : null;
}

export function mediaLabel(media: MediaEntry, locale: Locale): string {
  const vi = media.short_description_vi;
  const en = media.short_description;
  return (locale === "vi" ? vi ?? en : en ?? vi) ?? "";
}

export function sortedMedia(dossier: ListingV1, category: MediaEntry["media_category"]): MediaEntry[] {
  return dossier.media
    .filter((m) => m.media_category === category)
    .sort((a, b) => a.order - b.order);
}

/** Photo id is the 64-hex SHA-256 of the published file (`photos/<sha>.jpg`, §4.3). */
export function photoId(media: MediaEntry): string | null {
  if (media.photo_id) return media.photo_id;
  const match = PHOTO_PATH_ID_RE.exec(media.path);
  return match ? match[1] : null;
}

/**
 * A video's own still frame, or null. The tour poster and share image are 3D renders;
 * presenting one as the cover of a real walkthrough would be misleading, so any URL that
 * resolves to them is refused here rather than at each call site.
 */
export function videoPosterUrl(dossier: ListingV1, assetBase: string, video: MediaEntry): string | null {
  for (const raw of [video.poster_url, video.thumbnail_url]) {
    if (!raw) continue;
    let url: string | null = null;
    if (HTTPS_URL_RE.test(raw)) {
      try {
        url = new URL(raw).toString();
      } catch {
        url = null;
      }
    } else {
      url = bundleUrl(dossier, assetBase, raw);
    }
    if (!url || RENDER_IMAGE_RE.test(url.split(/[?#]/)[0]!)) continue;
    return url;
  }
  return null;
}
