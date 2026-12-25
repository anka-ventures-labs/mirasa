/**
 * Accept-Encoding negotiation (RFC 9110 §12.5.3) for objects stored as original bytes plus an
 * optional Brotli sibling.
 */

export type StoredEncoding = "br" | "identity";

const WEIGHT_RE = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/i;
const TRUSTED_HEADER_RE = /^x-[a-z0-9-]+$/i;

/**
 * Pick what to send, or null when nothing on offer is acceptable (406). Brotli needs the
 * client to accept it. Identity is acceptable unless `identity;q=0`, or `*;q=0` without an
 * `identity` member, refuses it.
 *
 * Scans in-place without allocating intermediate arrays or maps on the hot path. Of two
 * members for one coding the lower weight wins, and an unreadable weight refuses Brotli
 * but never identity.
 */
export function chooseEncoding(header: string | null, hasBrotli: boolean): StoredEncoding | null {
  if (header === null || header.length === 0) return "identity";

  let brQ: number | undefined;
  let idQ: number | undefined;
  let anyQ: number | undefined;

  let start = 0;
  const len = header.length;
  while (start <= len) {
    let comma = header.indexOf(",", start);
    if (comma === -1) comma = len;
    const semi = header.indexOf(";", start);
    const hasParam = semi !== -1 && semi < comma;
    const coding = header.slice(start, hasParam ? semi : comma).trim().toLowerCase();
    start = comma + 1;

    if (coding !== "br" && coding !== "identity" && coding !== "*") continue;

    let weight = 1;
    if (hasParam) {
      const extraSemi = header.indexOf(";", semi + 1);
      const match =
        extraSemi === -1 || extraSemi >= comma
          ? WEIGHT_RE.exec(header.slice(semi + 1, comma).trim())
          : null;
      if (!match && coding !== "br") continue;
      weight = match ? Number(match[1]) : 0;
    }

    if (coding === "br") brQ = brQ === undefined ? weight : Math.min(weight, brQ);
    else if (coding === "identity") idQ = idQ === undefined ? weight : Math.min(weight, idQ);
    else anyQ = anyQ === undefined ? weight : Math.min(weight, anyQ);
  }

  const brotli = hasBrotli ? (brQ ?? anyQ ?? 0) : 0;
  const identityRefused = (idQ ?? anyQ) === 0;
  if (brotli > 0 && (identityRefused || brotli >= (idQ ?? 0))) return "br";
  return identityRefused ? null : "identity";
}

/**
 * The client's own Accept-Encoding, or null when it is unknown.
 *
 * Cloudflare replaces Accept-Encoding with `br, gzip` on its way to the origin, which hides a
 * client that refuses Brotli. `TRUSTED_CLIENT_ACCEPT_ENCODING_HEADER` names a header in which
 * an edge Worker repeats the original (see infra/asus/cloudflared-mirasa-ingress.yml.example).
 * Set it only once the edge overwrites that header on every request. From then on
 * Accept-Encoding is ignored, and a missing header or an unusable name means identity.
 * While it is unset, a client that sends such a header is ignored.
 */
export function clientAcceptEncoding(
  headers: Headers,
  trustedHeader = process.env.TRUSTED_CLIENT_ACCEPT_ENCODING_HEADER,
): string | null {
  const name = trustedHeader?.trim();
  if (!name) return headers.get("accept-encoding");
  return TRUSTED_HEADER_RE.test(name) ? headers.get(name) : null;
}
