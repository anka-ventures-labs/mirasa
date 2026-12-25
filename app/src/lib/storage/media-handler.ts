import { NextResponse } from "next/server";
import { getPool } from "@/lib/db/pool";
import { isAmbiguousEncodedPath } from "@/lib/security/verify";
import {
  buildPublicTourKey,
  buildPublicTourPrefix,
  contentTypeForAssetPath,
  getStorageDriver,
  parsePublicMediaRouteSegments,
  resolveStorageConfig,
  sidecarPathFor,
  type StoragePort,
  type TourBundleFileEntry,
} from "@/lib/storage";
import { clientAcceptEncoding } from "./content-encoding";
import { serveRepresentation } from "./representation";

export interface ActiveBundleRecord {
  listingId: string;
  /** The URL segment this record answers to. Defaults to `listingId`. */
  routeKey?: string;
  /** Owner of the stored objects. Differs from `listingId` for co-listings. */
  propertyId: string;
  bundleId: string;
  contentSha256: string;
  storagePrefix: string;
  files: readonly TourBundleFileEntry[];
}

export type ActiveBundleLookup = (
  routeKey: string,
  bundleSha: string,
) => Promise<ActiveBundleRecord | null>;

export interface MediaHandlerDeps {
  lookupActiveBundle?: ActiveBundleLookup;
  storage?: StoragePort;
  publicBucket?: string;
  appOrigin?: string;
}

/**
 * Not even the visitor's own browser keeps a copy: a listing can become private at any
 * moment, and an unlisted one must not be found through its photographs.
 */
const MEDIA_HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } as const;
const DEFAULT_APP_ORIGIN = "https://mirasa.atumplatform.com";

function notFoundResponse(): NextResponse {
  return NextResponse.json(
    { ok: false, error: "not_found" },
    { status: 404, headers: MEDIA_HEADERS },
  );
}

/**
 * Default Postgres lookup using the least-privilege `app` pool. Never cached so E4
 * visibility/revocation changes take effect immediately.
 */
export async function defaultLookupActiveBundle(
  routeKey: string,
  bundleSha: string,
): Promise<ActiveBundleRecord | null> {
  const pool = getPool("app");
  if (!pool) return null;

  const res = await pool.query<{
    listing_id: string;
    property_id: string;
    bundle_id: string;
    content_sha256: string;
    storage_prefix: string;
    files: TourBundleFileEntry[] | null;
  }>(
    `SELECT listing_id, property_id, bundle_id, content_sha256, storage_prefix, files
       FROM public.public_asset_lookup($1, $2)`,
    [routeKey, bundleSha],
  );

  const row = res.rows[0];
  if (!row || !Array.isArray(row.files)) return null;

  return {
    listingId: String(row.listing_id),
    routeKey,
    propertyId: String(row.property_id),
    bundleId: String(row.bundle_id),
    contentSha256: String(row.content_sha256),
    storagePrefix: String(row.storage_prefix),
    files: row.files,
  };
}

function securityHeaders(assetPath: string, appOrigin: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Cache-Control": "private, no-store",
    "X-Robots-Tag": "noindex, nofollow",
    "Content-Type": contentTypeForAssetPath(assetPath),
    "X-Content-Type-Options": "nosniff",
  };
  if (assetPath.toLowerCase().endsWith(".html")) {
    headers["Content-Security-Policy"] = `frame-ancestors ${appOrigin.trim().replace(/\/+$/, "")}`;
    headers["Referrer-Policy"] = "no-referrer";
  }
  return headers;
}

/**
 * Gated public media & tour streaming handler (§2.6, §7.2 step 4).
 */
export async function handleMediaRequest(
  request: Request,
  segments: readonly string[],
  deps: MediaHandlerDeps = {},
): Promise<Response> {
  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return NextResponse.json(
      { ok: false, error: "method_not_allowed" },
      { status: 405, headers: { Allow: "GET, HEAD", ...MEDIA_HEADERS } },
    );
  }

  if (isAmbiguousEncodedPath(new URL(request.url).pathname)) return notFoundResponse();

  const parsed = parsePublicMediaRouteSegments(segments);
  if (!parsed) return notFoundResponse();

  const lookup = deps.lookupActiveBundle ?? defaultLookupActiveBundle;
  const activeBundle = await lookup(parsed.listingId, parsed.bundleSha);
  if (
    !activeBundle ||
    (activeBundle.routeKey ?? activeBundle.listingId) !== parsed.listingId ||
    activeBundle.contentSha256 !== parsed.bundleSha
  ) {
    return notFoundResponse();
  }

  const expectedPrefix = buildPublicTourPrefix(activeBundle.propertyId, parsed.bundleSha);
  if (activeBundle.storagePrefix !== expectedPrefix) return notFoundResponse();

  // Single-pass lookup of exact manifest entry and optional Brotli sibling
  const sidecarPath = sidecarPathFor(parsed.assetPath);
  let manifestEntry: TourBundleFileEntry | undefined;
  let sidecar: TourBundleFileEntry | undefined;
  for (const entry of activeBundle.files) {
    if (entry.path === parsed.assetPath) manifestEntry = entry;
    else if (sidecarPath && entry.path === sidecarPath) sidecar = entry;
    if (manifestEntry && (!sidecarPath || sidecar)) break;
  }
  if (!manifestEntry) return notFoundResponse();

  const stored = (entry: TourBundleFileEntry) => ({
    key: buildPublicTourKey(activeBundle.propertyId, parsed.bundleSha, entry.path),
    bytes: entry.bytes,
    sha256: entry.sha256,
  });

  return serveRepresentation({
    request,
    acceptEncoding: clientAcceptEncoding(request.headers),
    storage: deps.storage ?? getStorageDriver(),
    bucket: deps.publicBucket ?? resolveStorageConfig().publicBucket,
    identity: stored(manifestEntry),
    br: sidecar ? stored(sidecar) : null,
    headers: securityHeaders(
      parsed.assetPath,
      deps.appOrigin ?? process.env.APP_ORIGIN?.trim() ?? DEFAULT_APP_ORIGIN,
    ),
    errorHeaders: MEDIA_HEADERS,
    notFound: notFoundResponse,
  });
}
