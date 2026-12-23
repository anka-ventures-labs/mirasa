import { resolveAuthSessionFromHeaders, type AuthSessionResolver } from "@/app/api/account/_lib/session";
import { findListingStill } from "@/lib/account/listings";
import { buildPublicTourKey, getStorageDriver, resolveStorageConfig, type StoragePort } from "@/lib/storage";

const HEADERS = {
  "Cache-Control": "private, no-store",
  "X-Robots-Tag": "noindex, nofollow",
  "X-Content-Type-Options": "nosniff",
} as const;

export interface ListingStillOptions {
  readonly resolveSession?: AuthSessionResolver;
  readonly storage?: StoragePort;
  readonly publicBucket?: string;
}

/**
 * `GET /api/account/listings/<shortId>/media/<photo>`: one photograph, for a member of the
 * listing, whatever its visibility. The session is checked for every picture. Signed out,
 * not a member and no such picture are one answer.
 */
export async function handleListingStillGet(request: Request, shortId: string, still: string, options: ListingStillOptions = {}): Promise<Response> {
  const notFound = () => Response.json({ ok: false, error: "not_found" }, { status: 404, headers: HEADERS });
  const session = await (options.resolveSession ?? resolveAuthSessionFromHeaders)(request.headers);
  const found = session ? await findListingStill(session.sessionToken, shortId, still) : null;
  if (!found) return notFound();
  const object = await (options.storage ?? getStorageDriver()).getObjectStream({
    bucket: options.publicBucket ?? resolveStorageConfig().publicBucket,
    key: buildPublicTourKey(found.property_id, found.bundle_sha256, found.path),
  });
  if (!object) return notFound();
  return new Response(object.body, {
    headers: {
      ...HEADERS,
      "Content-Type": "image/jpeg",
      "Content-Length": String(object.contentLength),
      "Content-Security-Policy": "default-src 'none'",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
}
