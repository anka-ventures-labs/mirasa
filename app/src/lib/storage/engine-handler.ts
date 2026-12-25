import { DEFAULT_APP_ORIGIN, DEFAULT_TOURS_ORIGIN } from "@/lib/listings/config";
import {
  buildPublicEngineKey,
  buildPublicEngineSidecarKey,
  getStorageDriver,
  loadApprovedEngine,
  parsePublicEnginePath,
  resolveStorageConfig,
  type StoragePort,
} from "@/lib/storage";
import { serveRepresentation } from "./representation";

export interface EngineHandlerDeps {
  storage?: StoragePort;
  publicBucket?: string;
}

const DENIED = { "Cache-Control": "no-store", "X-Robots-Tag": "noindex, nofollow" } as const;
const IMMUTABLE_WASM_HEADERS = {
  "Cache-Control": "public, max-age=31536000, immutable",
  "Content-Type": "application/wasm",
  "X-Content-Type-Options": "nosniff",
} as const;
const IMMUTABLE_JS_HEADERS = {
  "Cache-Control": "public, max-age=31536000, immutable",
  "Content-Type": "application/javascript; charset=utf-8",
  "X-Content-Type-Options": "nosniff",
} as const;

let cachedOrigins: { rawTours: string; rawApp: string; tours: string; app: string } | null = null;

function resolveOriginHosts(): { tours: string; app: string } {
  const rawTours = process.env.TOURS_ORIGIN || DEFAULT_TOURS_ORIGIN;
  const rawApp = process.env.APP_ORIGIN || DEFAULT_APP_ORIGIN;
  if (cachedOrigins && cachedOrigins.rawTours === rawTours && cachedOrigins.rawApp === rawApp) {
    return cachedOrigins;
  }
  cachedOrigins = {
    rawTours,
    rawApp,
    tours: new URL(rawTours).host,
    app: new URL(rawApp).host,
  };
  return cachedOrigins;
}

/**
 * `GET|HEAD <TOURS_ORIGIN>/engine/<engineId>/<filename>`: the Godot runtime every tour shares.
 *
 * It is public and cached for a year, so it repeats what the middleware checks instead of
 * trusting it: tours host only, exact path, and an engine an operator has released. Host is
 * read from the request itself, never from a forwarding header, and nothing here looks at
 * cookies or credentials. Only successful answers may be cached.
 */
export async function handleEngineRequest(
  request: Request,
  deps: EngineHandlerDeps = {},
): Promise<Response> {
  const notFound = () => new Response(null, { status: 404, headers: DENIED });

  const { tours, app } = resolveOriginHosts();
  if (tours === app || request.headers.get("host")?.toLowerCase() !== tours) return notFound();

  const method = request.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return new Response(null, { status: 405, headers: { ...DENIED, Allow: "GET, HEAD" } });
  }

  const parsed = parsePublicEnginePath(new URL(request.url).pathname);
  if (!parsed) return notFound();

  const storage = deps.storage ?? getStorageDriver();
  const bucket = deps.publicBucket ?? resolveStorageConfig().publicBucket;
  const engine = await loadApprovedEngine(storage, bucket, parsed.engineId);
  if (!engine) return notFound();

  const file = engine.files[parsed.filename];
  return serveRepresentation({
    request,
    // Not the visitor's own header, even when the edge repeats it: a shared cache asks once for
    // everybody and does not know that header. Cloudflare converts for a visitor without Brotli.
    acceptEncoding: request.headers.get("accept-encoding"),
    storage,
    bucket,
    identity: { ...file, key: buildPublicEngineKey(parsed.engineId, parsed.filename) },
    br: { ...file.br, key: buildPublicEngineSidecarKey(parsed.engineId, parsed.filename) },
    headers: parsed.filename === "index.wasm" ? IMMUTABLE_WASM_HEADERS : IMMUTABLE_JS_HEADERS,
    errorHeaders: DENIED,
    notFound,
  });
}
