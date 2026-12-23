/**
 * Scoped S3 key prefix helpers, path-traversal guards, and strict MIME resolution
 * (§2.5, §2.6, §7.2).
 */

export class StorageKeyError extends Error {
  readonly code: string;

  constructor(message: string, code = "invalid_storage_key") {
    super(message);
    this.name = "StorageKeyError";
    this.code = code;
  }
}

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{7,127}$/;
const SAFE_REL_PATH_RE = /^[A-Za-z0-9_./-]+$/;
const STAGING_PREFIX_RE = /^staging\/([a-zA-Z0-9][a-zA-Z0-9_-]{7,127})\/$/;
const PUBLIC_TOUR_KEY_RE =
  /^public\/tours\/([a-zA-Z0-9][a-zA-Z0-9_-]{7,127})\/([0-9a-f]{64})\/([A-Za-z0-9_./-]+)$/;

const FORBIDDEN_MEDIA_ROOTS = new Set(["staging", "private", "public"]);

/**
 * Validate a scoped identifier (listing ID, publication ID, draft ID, etc.).
 */
export function validateStorageId(value: string, label = "identifier"): string {
  if (typeof value !== "string" || !SAFE_ID_RE.test(value)) {
    throw new StorageKeyError(
      `Invalid ${label}: must match ${SAFE_ID_RE.source}`,
      "invalid_identifier",
    );
  }
  return value;
}

/**
 * Validate a lowercase 64-character SHA-256 hex digest.
 */
export function validateSha256Hex(value: string, label = "sha256"): string {
  if (typeof value !== "string" || !SHA256_HEX_RE.test(value)) {
    throw new StorageKeyError(
      `Invalid ${label}: must be 64 lowercase hex characters`,
      "invalid_sha256",
    );
  }
  return value;
}

/**
 * Strictly validate and normalize a relative asset path inside a bundle or staging prefix.
 * Rejects leading/trailing slashes, empty segments, `.` / `..`, backslashes, null bytes,
 * percent-encoded sequences, and disallowed characters.
 */
export function sanitizeRelativeAssetPath(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0 || rawPath.length > 512) {
    throw new StorageKeyError("Asset path must be a non-empty string up to 512 chars");
  }
  if (
    rawPath.startsWith("/") ||
    rawPath.endsWith("/") ||
    rawPath.includes("\\") ||
    rawPath.includes("\0") ||
    rawPath.includes("%") ||
    rawPath.includes("//") ||
    !SAFE_REL_PATH_RE.test(rawPath)
  ) {
    throw new StorageKeyError(`Rejected unsafe asset path: ${rawPath}`);
  }

  const segments = rawPath.split("/");
  for (const segment of segments) {
    if (segment.length === 0 || segment === "." || segment === "..") {
      throw new StorageKeyError(`Path traversal segment rejected: ${rawPath}`);
    }
  }

  return segments.join("/");
}

/**
 * Private staging prefix: `staging/<publicationId>/`
 */
export function buildStagingPrefix(publicationId: string): string {
  const validId = validateStorageId(publicationId, "publicationId");
  return `staging/${validId}/`;
}

/**
 * Private staging object key: `staging/<publicationId>/<relPath>`
 */
export function buildStagingKey(publicationId: string, relPath: string): string {
  const prefix = buildStagingPrefix(publicationId);
  const cleanRel = sanitizeRelativeAssetPath(relPath);
  return `${prefix}${cleanRel}`;
}

/**
 * Parse and validate a staging prefix strictly matching `staging/<publicationId>/`.
 */
export function parseStagingPrefix(prefix: string): {
  publicationId: string;
  prefix: string;
} {
  if (typeof prefix !== "string") {
    throw new StorageKeyError("Staging prefix must be a string");
  }
  const match = STAGING_PREFIX_RE.exec(prefix);
  if (!match) {
    throw new StorageKeyError(
      `Invalid staging prefix: expected staging/<publicationId>/`,
      "invalid_staging_prefix",
    );
  }
  return {
    publicationId: match[1],
    prefix,
  };
}

/**
 * Returns true if `key` is a valid key strictly inside private `staging/<publicationId>/...`.
 */
export function isStagingKey(key: string): boolean {
  if (typeof key !== "string" || !key.startsWith("staging/")) return false;
  const firstSlash = key.indexOf("/");
  const secondSlash = key.indexOf("/", firstSlash + 1);
  if (secondSlash === -1) return false;
  const pubId = key.slice(firstSlash + 1, secondSlash);
  const relPath = key.slice(secondSlash + 1);
  try {
    validateStorageId(pubId, "publicationId");
    sanitizeRelativeAssetPath(relPath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Immutable published tour prefix: `public/tours/<propertyId>/<bundleSha>/`.
 * The twin belongs to the home, so every listing of that home shares it. Listings that
 * existed before E1 have `property_id = listing_id`, which keeps their old prefix.
 */
export function buildPublicTourPrefix(propertyId: string, bundleSha: string): string {
  const validPropertyId = validateStorageId(propertyId, "propertyId");
  const validSha = validateSha256Hex(bundleSha, "bundleSha");
  return `public/tours/${validPropertyId}/${validSha}/`;
}

/**
 * Immutable published tour object key: `public/tours/<propertyId>/<bundleSha>/<relPath>`
 */
export function buildPublicTourKey(
  propertyId: string,
  bundleSha: string,
  relPath: string,
): string {
  const prefix = buildPublicTourPrefix(propertyId, bundleSha);
  const cleanRel = sanitizeRelativeAssetPath(relPath);
  return `${prefix}${cleanRel}`;
}

/**
 * Returns true if `key` is a valid immutable published tour key.
 */
export function isPublicTourKey(key: string): boolean {
  if (typeof key !== "string") return false;
  const match = PUBLIC_TOUR_KEY_RE.exec(key);
  if (!match) return false;
  try {
    sanitizeRelativeAssetPath(match[3]);
    return true;
  } catch {
    return false;
  }
}

/**
 * The four files every export of one Godot template shares, in canonical order. They hold no
 * listing data and are the only objects served from the ungated `/engine/<id>/` path.
 */
export const ENGINE_FILENAMES = [
  "index.audio.position.worklet.js",
  "index.audio.worklet.js",
  "index.js",
  "index.wasm",
] as const;

export type EngineFilename = (typeof ENGINE_FILENAMES)[number];

const ENGINE_PATH_RE = /^\/engine\/([0-9a-f]{64})\/([a-z.]+)$/;

export function isEngineFilename(value: string): value is EngineFilename {
  return (ENGINE_FILENAMES as readonly string[]).includes(value);
}

/**
 * `public/engine/<engineId>/<filename>` for one of the four engine files and nothing else.
 * Whether that engine is approved is a separate question: see `loadApprovedEngine`.
 */
export function buildPublicEngineKey(engineId: string, filename: string): string {
  const validId = validateSha256Hex(engineId, "engineId");
  if (!isEngineFilename(filename)) {
    throw new StorageKeyError(`Not an engine file: ${filename}`, "invalid_engine_file");
  }
  return `public/engine/${validId}/${filename}`;
}

/** The stored Brotli sibling. Only content negotiation reaches it: it has no URL. */
export function buildPublicEngineSidecarKey(engineId: string, filename: string): string {
  return `${buildPublicEngineKey(engineId, filename)}.br`;
}

/** The approval record `scripts/release-engine.mjs` writes last. It has no URL either. */
export function buildPublicEngineInventoryKey(engineId: string): string {
  return `public/engine/${validateSha256Hex(engineId, "engineId")}/inventory.json`;
}

/**
 * Match a raw URL path against `/engine/<64 lowercase hex>/<one of four names>`. Escapes, dot
 * segments, repeated slashes, `.br` and trailing slashes all fail the exact match.
 */
export function parsePublicEnginePath(
  pathname: string,
): { engineId: string; filename: EngineFilename } | null {
  const match = ENGINE_PATH_RE.exec(pathname);
  if (!match || !isEngineFilename(match[2])) return null;
  return { engineId: match[1], filename: match[2] };
}

/** A public URL names a listing. Which object it maps to is decided by the database. */
export interface ParsedPublicMediaPath {
  listingId: string;
  bundleSha: string;
  assetPath: string;
}

/**
 * Parse `/api/media/[...path]` route segments into a validated listing, bundle and asset path.
 *
 * Accepts:
 *   - `/api/media/tours/<listingId>/<bundleSha>/<assetPath...>`
 *   - `/api/media/<listingId>/<bundleSha>/<assetPath...>`
 *
 * Always rejects `staging/*`, `private/*`, `public/*`, `bundle.json`, `.br` sidecars (served
 * only by negotiation on the file they stand for), traversal segments,
 * percent-encoded characters, and malformed listing IDs or SHA-256 digests.
 */
export function parsePublicMediaRouteSegments(
  segments: readonly string[],
): ParsedPublicMediaPath | null {
  if (!Array.isArray(segments) || segments.length < 3) {
    return null;
  }

  for (const seg of segments) {
    if (
      typeof seg !== "string" ||
      seg.length === 0 ||
      seg === "." ||
      seg === ".." ||
      seg.includes("/") ||
      seg.includes("\\") ||
      seg.includes("\0") ||
      seg.includes("%")
    ) {
      return null;
    }
  }

  if (FORBIDDEN_MEDIA_ROOTS.has(segments[0].toLowerCase())) {
    return null;
  }

  let listingId: string;
  let bundleSha: string;
  let assetSegments: readonly string[];

  if (segments[0] === "tours") {
    if (segments.length < 4) return null;
    listingId = segments[1];
    bundleSha = segments[2];
    assetSegments = segments.slice(3);
  } else {
    listingId = segments[0];
    bundleSha = segments[1];
    assetSegments = segments.slice(2);
  }

  try {
    const validListingId = validateStorageId(listingId, "listingId");
    const validBundleSha = validateSha256Hex(bundleSha, "bundleSha");
    const assetPath = sanitizeRelativeAssetPath(assetSegments.join("/"));
    if (assetPath === "bundle.json" || /\.br(?:\/|$)/i.test(assetPath)) {
      return null;
    }
    return {
      listingId: validListingId,
      bundleSha: validBundleSha,
      assetPath,
    };
  } catch {
    return null;
  }
}

/**
 * Strict MIME Content-Type resolution for published tour & media assets (§2.6, §7.2).
 * Always serves `.wasm` as `application/wasm` for streaming compilation and `.pck` as
 * `application/octet-stream`.
 */
export function contentTypeForAssetPath(relPath: string): string {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".pck")) return "application/octet-stream";
  if (lower.endsWith(".html") || lower.endsWith(".htm")) {
    return "text/html; charset=utf-8";
  }
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "application/javascript; charset=utf-8";
  }
  if (lower.endsWith(".css")) return "text/css; charset=utf-8";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".webm")) return "video/webm";
  if (lower.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}
