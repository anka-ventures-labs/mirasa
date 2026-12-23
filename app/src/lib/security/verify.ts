import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Constant-time string comparison hashing both inputs to 32-byte SHA-256 digests
 * so neither secret content nor length leaks via timing side channels.
 */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const digestA = createHash("sha256").update(a, "utf8").digest();
  const digestB = createHash("sha256").update(b, "utf8").digest();
  return timingSafeEqual(digestA, digestB);
}

export function sha256Buffer(input: string | Buffer): Buffer {
  return createHash("sha256").update(input).digest();
}

export function sha256Hex(input: string | Buffer): string {
  return createHash("sha256").update(input).digest("hex");
}

export function computeHmacSha256Buffer(secret: string, payload: string): Buffer {
  return createHmac("sha256", secret).update(payload, "utf8").digest();
}

export function computeHmacSha256Hex(secret: string, payload: string): string {
  return createHmac("sha256", secret).update(payload, "utf8").digest("hex");
}

/**
 * Extract Bearer token from the Authorization header (case-insensitive scheme).
 */
export function extractBearerToken(request: Request): string | null {
  const header = request.headers.get("authorization");
  if (!header || !header.toLowerCase().startsWith("bearer ")) {
    return null;
  }
  const token = header.slice(7).trim();
  return token.length > 0 ? token : null;
}

/**
 * Fail-closed Bearer token comparison against an expected secret.
 */
export function verifyBearerToken(
  request: Request,
  expectedToken: string | undefined,
): boolean {
  const expected = expectedToken?.trim();
  if (!expected) return false;
  const provided = extractBearerToken(request);
  if (!provided) return false;
  return timingSafeEqualStrings(provided, expected);
}

/**
 * Fail-closed exact header secret comparison.
 */
export function verifyHeaderSecret(
  request: Request,
  headerName: string,
  expectedSecret: string | undefined,
): boolean {
  const expected = expectedSecret?.trim();
  if (!expected) return false;
  const provided = request.headers.get(headerName)?.trim();
  if (!provided) return false;
  return timingSafeEqualStrings(provided, expected);
}

/**
 * Extract the trusted client IP.
 * In production, accepts ONLY `cf-connecting-ip` supplied by Cloudflare Tunnel (§2.3).
 */
export function extractTrustedClientIp(request: Request): string {
  const isProd =
    process.env.MIRASA_ENV === "production" ||
    process.env.NODE_ENV === "production";

  const cfIp = request.headers.get("cf-connecting-ip")?.trim();
  if (cfIp) return cfIp;

  if (isProd) {
    return "0.0.0.0";
  }

  const xff = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  if (xff) return xff;

  const realIp = request.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;

  return "127.0.0.1";
}

/**
 * Verify exact `Origin` header on state-changing browser requests (§2.6, §6.2 T25).
 * Returns false if `Origin` is present and not in `allowedOrigins`, or if missing when required.
 */
export function verifyMutationOrigin(
  request: Request,
  allowedOrigins: readonly string[],
  options: { requireOriginHeader?: boolean } = {},
): boolean {
  const origin = request.headers.get("origin")?.trim();
  if (!origin) {
    return !options.requireOriginHeader;
  }
  const normalizedAllowed = new Set(
    allowedOrigins.map((o) => o.trim().replace(/\/+$/, "").toLowerCase()),
  );
  return normalizedAllowed.has(origin.replace(/\/+$/, "").toLowerCase());
}

/**
 * Detect ambiguous encoded paths, traversal sequences, null bytes, or backslashes (§2.3).
 */
export function isAmbiguousEncodedPath(rawPath: string): boolean {
  if (!rawPath) return false;
  const lower = rawPath.toLowerCase();
  if (
    lower.includes("\\") ||
    lower.includes("%2f") ||
    lower.includes("%5c") ||
    lower.includes("%2e") ||
    lower.includes("%00") ||
    lower.includes("%25") ||
    lower.includes("\0")
  ) {
    return true;
  }
  const segments = rawPath.split("/");
  return segments.some((seg) => seg === "." || seg === "..");
}
