/**
 * Local model of the delivery rules in docs/TURNKEY_ENGINE_PLAN.md §2.2, for tests and
 * measurement only. It serves one verified export from 127.0.0.1:
 *
 *   /tour/<file>          listing files, private and never cached
 *   /engine/<id>/<file>   the pinned engine, public and immutable
 *
 * It says nothing about how the app, Caddy or Cloudflare behave.
 *
 *   node ops/mirasa-ops/tools/delivery-server.mjs <build dir> [port]
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { contentTypeForPath, sha256Hex } from "../src/bundle.mjs";
import { ENGINE_FILES, verifyExport } from "../src/verify-export.mjs";

/**
 * Pick "br", "identity" or null (406) for an Accept-Encoding header.
 */
export function chooseEncoding(header, hasBrotli) {
  if (header === undefined) return "identity";
  const weights = new Map();
  for (const part of header.split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim().toLowerCase());
    if (!name) continue;
    const q = params.find((p) => /^q\s*=/.test(p));
    const value = q === undefined ? 1 : Number(q.split("=")[1]);
    weights.set(name, value >= 0 && value <= 1 ? value : 0);
  }
  const any = weights.get("*");
  const brotli = hasBrotli ? (weights.get("br") ?? any ?? 0) : 0;
  // Identity stays acceptable unless it, or everything unnamed, is refused.
  const refused = (weights.get("identity") ?? any) === 0;
  if (brotli > 0 && (refused || brotli >= (weights.get("identity") ?? 0))) {
    return "br";
  }
  return refused ? null : "identity";
}

function representation(buf) {
  return { buf, etag: `"${sha256Hex(buf)}"` };
}

/** Everything that may be served, by exact request path. */
function inventory(buildDir) {
  // Not the bundle: a home without photos has no poster and still has to be tested.
  const verification = verifyExport(buildDir);
  if (!verification.ok) {
    throw new Error(`Export verification failed:\n- ${verification.errors.join("\n- ")}`);
  }
  const { buildRoot, godotDir, sidecars } = verification.summary;
  const photos = path.join(godotDir, "photos");
  const files = [
    ...readdirSync(godotDir).filter((n) => statSync(path.join(godotDir, n)).isFile()),
    ...(existsSync(photos) ? readdirSync(photos).map((n) => `photos/${n}`) : []),
  ].filter((n) => !n.endsWith(".br"));
  const packed = new Set(sidecars.map((s) => s.path));
  const routes = new Map();
  const read = (p) => representation(readFileSync(p));
  for (const name of files) {
    routes.set(`/tour/${name}`, {
      type: contentTypeForPath(name),
      cache: "private, no-store",
      identity: read(path.join(godotDir, name)),
      br: packed.has(`godot/${name}.br`) ? read(path.join(godotDir, `${name}.br`)) : null,
    });
  }
  const id = verification.summary.sharedEngineId;
  if (id) {
    const pinned = JSON.parse(
      readFileSync(path.join(buildRoot, "engine_manifest.json"), "utf8"),
    );
    for (const name of ENGINE_FILES) {
      const full = path.join(buildRoot, "engine", id, name);
      if (!existsSync(full)) throw new Error(`Missing engine file: ${name}`);
      const entry = {
        type: pinned.files[name].content_type,
        cache: "public, max-age=31536000, immutable",
        identity: read(full),
        br: read(`${full}.br`),
      };
      if (
        entry.identity.etag !== `"${pinned.files[name].sha256}"` ||
        entry.br.etag !== `"${pinned.files[name].br.sha256}"`
      ) {
        throw new Error(`Engine file differs from its manifest: ${name}`);
      }
      routes.set(`/engine/${id}/${name}`, entry);
    }
  }
  return routes;
}

export function createDeliveryServer(buildDir) {
  const routes = inventory(buildDir);
  /** Body bytes sent, in request order. */
  const log = [];

  const server = createServer((req, res) => {
    const target = req.url.split("?")[0];
    const send = (status, headers, body = null) => {
      const bytes = req.method === "HEAD" || !body ? 0 : body.byteLength;
      log.push({
        path: target,
        status,
        encoding: headers["Content-Encoding"] ?? "identity",
        bytes,
      });
      res.writeHead(status, {
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "no-store",
        ...headers,
      });
      res.end(bytes ? body : undefined);
    };

    if (req.method !== "GET" && req.method !== "HEAD") {
      return send(405, { Allow: "GET, HEAD" });
    }
    // Exact names only: no sidecar, dot segment or escaped spelling has a route.
    const route = routes.get(target === "/tour/" ? "/tour/index.html" : target);
    if (!route) return send(404, {});

    const common = { "Cache-Control": route.cache, Vary: "Accept-Encoding" };
    const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? "");
    const wantsRange =
      req.method === "GET" &&
      range &&
      (range[1] || range[2]) &&
      (req.headers["if-range"] ?? route.identity.etag) === route.identity.etag;
    // A range counts bytes of the original file, so it never applies to Brotli.
    const encoding = chooseEncoding(
      req.headers["accept-encoding"],
      Boolean(route.br) && !wantsRange,
    );
    if (encoding === null) {
      return send(406, { ...common, "Cache-Control": "no-store" });
    }
    const { buf, etag } = route[encoding];
    const headers = {
      ...common,
      ETag: etag,
      ...(encoding === "br" ? { "Content-Encoding": "br" } : {}),
    };
    const known = (req.headers["if-none-match"] ?? "")
      .split(",")
      .map((tag) => tag.trim().replace(/^W\//, ""));
    if (known.includes(etag) || known.includes("*")) return send(304, headers);
    headers["Content-Type"] = route.type;
    if (wantsRange) {
      const size = buf.byteLength;
      const start = range[1] ? Number(range[1]) : Math.max(0, size - Number(range[2]));
      const end = range[1] && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1;
      if (start > end) {
        return send(416, { ...common, "Content-Range": `bytes */${size}` });
      }
      return send(
        206,
        {
          ...headers,
          "Content-Range": `bytes ${start}-${end}/${size}`,
          "Content-Length": end - start + 1,
        },
        buf.subarray(start, end + 1),
      );
    }
    return send(200, { ...headers, "Content-Length": buf.byteLength }, buf);
  });

  return {
    server,
    log,
    async listen(port = 0) {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [buildDir, port = "0"] = process.argv.slice(2);
  if (!buildDir) {
    console.error("Usage: delivery-server.mjs <build dir> [port]");
    process.exit(1);
  }
  console.log(`${await createDeliveryServer(buildDir).listen(Number(port))}/tour/`);
}
