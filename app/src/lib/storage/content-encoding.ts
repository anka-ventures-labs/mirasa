/**
 * Accept-Encoding negotiation (RFC 9110 §12.5.3) for objects stored as original bytes plus an
 * optional Brotli sibling.
 */

export type StoredEncoding = "br" | "identity";

const WEIGHT_RE = /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/;

/**
 * Weight per coding. Of two members for one coding the lower weight wins, and an unreadable
 * weight refuses Brotli but never identity: an unclear header gets the original bytes.
 */
function parseWeights(header: string): Map<string, number> {
  const weights = new Map<string, number>();
  for (const member of header.toLowerCase().split(",")) {
    const [coding, ...params] = member.split(";").map((part) => part.trim());
    let weight = 1;
    if (params.length > 0) {
      const match = params.length === 1 ? WEIGHT_RE.exec(params[0]) : null;
      if (!match && coding !== "br") continue;
      weight = Number(match?.[1] ?? 0);
    }
    weights.set(coding, Math.min(weight, weights.get(coding) ?? 1));
  }
  return weights;
}

/**
 * Pick what to send, or null when nothing on offer is acceptable (406). Brotli needs the
 * client to accept it. Identity is acceptable unless `identity;q=0`, or `*;q=0` without an
 * `identity` member, refuses it.
 */
export function chooseEncoding(header: string | null, hasBrotli: boolean): StoredEncoding | null {
  if (header === null) return "identity";
  const weights = parseWeights(header);
  const any = weights.get("*");
  const brotli = hasBrotli ? (weights.get("br") ?? any ?? 0) : 0;
  const identityRefused = (weights.get("identity") ?? any) === 0;
  if (brotli > 0 && (identityRefused || brotli >= (weights.get("identity") ?? 0))) return "br";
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
  return /^x-[a-z0-9-]+$/i.test(name) ? headers.get(name) : null;
}
