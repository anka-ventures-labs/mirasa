import { parseHttpRangeHeader } from "./bundle";
import { chooseEncoding } from "./content-encoding";
import type { StoragePort } from "./types";

export interface StoredRepresentation {
  key: string;
  bytes: number;
  sha256: string;
}

export interface RepresentationInput {
  request: Request;
  /** What the receiver accepts, or null when that is unknown. */
  acceptEncoding: string | null;
  storage: StoragePort;
  bucket: string;
  identity: StoredRepresentation;
  br: StoredRepresentation | null;
  /** Content-Type, cache policy and security headers of a successful response. */
  headers: Readonly<Record<string, string>>;
  /** Cache policy of everything else. */
  errorHeaders: Readonly<Record<string, string>>;
  notFound: () => Response;
}

/** If-None-Match uses weak comparison: a proxy may have weakened the tag it passes back. */
function matchesEtag(header: string | null, etag: string): boolean {
  if (!header) return false;
  if (header === etag || header === "*") return true;
  let start = 0;
  const len = header.length;
  while (start <= len) {
    let comma = header.indexOf(",", start);
    if (comma === -1) comma = len;
    let tag = header.slice(start, comma).trim();
    if (tag.startsWith("W/")) tag = tag.slice(2);
    if (tag === "*" || tag === etag) return true;
    start = comma + 1;
  }
  return false;
}

/**
 * Answer GET or HEAD for one stored file. The caller has already decided that this request may
 * read it: nothing here looks at who is asking.
 *
 * The encoding is chosen first, so HEAD, 304, length and ETag all describe the same bytes. A
 * Range counts bytes of the original file and therefore always means identity.
 */
export async function serveRepresentation(input: RepresentationInput): Promise<Response> {
  const { request, storage, bucket } = input;
  const range = request.headers.get("range");
  const encoding = chooseEncoding(input.acceptEncoding, input.br !== null && range === null);
  if (encoding === null) {
    return new Response(null, {
      status: 406,
      headers: { ...input.errorHeaders, Vary: "Accept-Encoding" },
    });
  }

  const chosen = encoding === "br" ? input.br! : input.identity;
  const etag = `"${chosen.sha256}"`;
  const headers: Record<string, string> = {
    ...input.headers,
    ETag: etag,
    Vary: "Accept-Encoding",
    "Accept-Ranges": "bytes",
  };

  if (range === null && matchesEtag(request.headers.get("if-none-match"), etag)) {
    return new Response(null, { status: 304, headers });
  }
  if (encoding === "br") headers["Content-Encoding"] = "br";
  headers["Content-Length"] = String(chosen.bytes);

  // A stored object of another length is not the file that was verified.
  const isHead = request.method.toUpperCase() === "HEAD";
  // If-Range with another tag asks for the whole file instead of a part of a different one.
  const ifRange = request.headers.get("if-range")?.trim();
  if (isHead || (range !== null && (!ifRange || ifRange === etag))) {
    const head = await storage.headObject({ bucket, key: chosen.key });
    if (head?.contentLength !== chosen.bytes) return input.notFound();
    if (isHead) return new Response(null, { status: 200, headers });

    const parsed = parseHttpRangeHeader(range!, chosen.bytes);
    if (!parsed.ok) {
      return new Response(null, {
        status: 416,
        headers: {
          ...input.errorHeaders,
          "Content-Range": `bytes */${chosen.bytes}`,
          "Accept-Ranges": "bytes",
          Vary: "Accept-Encoding",
        },
      });
    }
    const { start, end } = parsed.range;
    const part = await storage.getObjectStream({ bucket, key: chosen.key, range: parsed.range });
    if (!part) return input.notFound();
    if (
      part.contentEncoding ||
      part.statusCode !== 206 ||
      part.contentLength !== end - start + 1 ||
      part.contentRange !== `bytes ${start}-${end}/${chosen.bytes}`
    ) {
      await part.body.cancel().catch(() => undefined);
      return input.notFound();
    }
    headers["Content-Length"] = String(end - start + 1);
    headers["Content-Range"] = `bytes ${start}-${end}/${chosen.bytes}`;
    return new Response(part.body, { status: 206, headers });
  }

  const object = await storage.getObjectStream({ bucket, key: chosen.key });
  if (!object) return input.notFound();
  if (object.contentEncoding || object.statusCode !== 200 || object.contentLength !== chosen.bytes) {
    await object.body.cancel().catch(() => undefined);
    return input.notFound();
  }
  return new Response(object.body, { status: 200, headers });
}
