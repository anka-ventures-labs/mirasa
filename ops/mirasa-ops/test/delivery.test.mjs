/** cd ops/mirasa-ops && node --test */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { brotliCompressSync, brotliDecompressSync } from "node:zlib";
import { buildTourBundle } from "../src/bundle.mjs";
import { publishPilot } from "../src/publish.mjs";
import { ENGINE_FILES, engineId, PACK_FILES, verifyExport } from "../src/verify-export.mjs";
import { readManifest } from "../tools/app-manifest.mjs";
import { chooseEncoding, createDeliveryServer } from "../tools/delivery-server.mjs";

const KEY = "listing-for-tests";
const LISTED = ["index.html", ...PACK_FILES].map((n) => `godot/${n}.br`).sort();
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
const made = [];
after(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** The smallest JPEG the metadata inspection accepts. */
function jpeg(width, height) {
  const sof = [0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, 1, 1, 17, 0];
  return Buffer.from([0xff, 0xd8, ...sof, 0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 1, 2, 0xff, 0xd9]);
}

const BIG = {
  "index.pck": Buffer.from("GDPC scene ".repeat(900)),
  "unit.mobile.pck": Buffer.from("GDPC etc2 ".repeat(800)),
  "unit.desktop.pck": Buffer.from("GDPC s3tc ".repeat(1000)),
  "index.wasm": Buffer.from("\0asm engine ".repeat(700)),
  "index.js": Buffer.from("const Engine = 1;\n".repeat(200)),
  "index.audio.worklet.js": Buffer.from("// worklet\n".repeat(20)),
  "index.audio.position.worklet.js": Buffer.from("// position\n".repeat(20)),
};

function build(profile) {
  const root = mkdtempSync(path.join(tmpdir(), "mirasa-delivery-"));
  made.push(root);
  const godot = path.join(root, "godot");
  const photo = jpeg(640, 480);
  const src = `photos/${sha(photo)}.jpg`;
  mkdirSync(path.join(godot, "photos"), { recursive: true });
  mkdirSync(path.join(root, "web"));
  writeFileSync(path.join(godot, src), photo);
  writeFileSync(path.join(godot, "blueprint.png"), "plan");
  writeFileSync(path.join(root, "poster.jpg"), jpeg(1280, 720));
  writeFileSync(path.join(root, "og.jpg"), jpeg(1200, 630));
  writeFileSync(
    path.join(root, "web", "unit_frame.json"),
    JSON.stringify({
      site: { id: "demo-studio" },
      views: [["living", [0, 0, 0], [0, 0, 1], 60]],
      view_labels: { living: { vi: "Phòng khách", en: "Living room" } },
      photos: [{ src, label: "Living", view: "living" }],
    }),
  );
  for (const [name, buf] of Object.entries(BIG)) writeFileSync(path.join(godot, name), buf);
  let shell = '<script src="index.js"></script>';
  if (profile === "delivery") {
    const id = engineId(Object.fromEntries(ENGINE_FILES.map((n) => [n, sha(BIG[n])])));
    shell = `<script src="/engine/${id}/index.js"></script>\nconst GODOT_CONFIG = {"executable":"/engine/${id}/index","mainPack":"index.pck"};`;
    const files = {};
    mkdirSync(path.join(root, "engine", id), { recursive: true });
    for (const name of ENGINE_FILES) {
      const br = brotliCompressSync(BIG[name]);
      writeFileSync(path.join(root, "engine", id, name), BIG[name]);
      writeFileSync(path.join(root, "engine", id, `${name}.br`), br);
      files[name] = {
        bytes: BIG[name].length,
        sha256: sha(BIG[name]),
        content_type: name.endsWith(".wasm") ? "application/wasm" : "application/javascript",
        br: { bytes: br.length, sha256: sha(br) },
      };
    }
    writeFileSync(
      path.join(root, "engine_manifest.json"),
      JSON.stringify({ schema: "mirasa.engine/1", engine_id: id, template_sha256: "a".repeat(64), files }),
    );
    for (const [name, buf] of [...Object.entries(BIG), ["index.html", Buffer.from(shell)]]) {
      writeFileSync(path.join(godot, `${name}.br`), brotliCompressSync(buf));
    }
  }
  writeFileSync(path.join(godot, "index.html"), shell);
  return { root, godot };
}

test("a standalone export verifies and bundles as before", () => {
  const { root } = build("standalone");
  const result = verifyExport(root);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.summary.sidecars, []);
  const { manifest } = buildTourBundle(root, { listingKey: KEY });
  assert(!manifest.files.some((f) => f.path.endsWith(".br")));
  assert.deepEqual(manifest.views[0].label, { vi: "Phòng khách", en: "Living room" });
  assert.throws(() => buildTourBundle(root), /listingKey/, "no bundle may borrow a listing");
});

test("a picture from inside the tour is listed as one, and is never a copy of a photo", async (t) => {
  const { root } = build("standalone");
  assert.equal(buildTourBundle(root, { listingKey: KEY }).manifest.still, undefined);
  const still = path.join(root, "tour-still.jpg");
  writeFileSync(still, jpeg(1600, 900));
  assert.deepEqual(verifyExport(root).errors, []);
  const { manifest } = buildTourBundle(root, { listingKey: KEY });
  assert.deepEqual(manifest.still, { path: "tour-still.jpg", sha256: sha(jpeg(1600, 900)), bytes: jpeg(1600, 900).length, width: 1600, height: 900 });
  assert(manifest.files.some((f) => f.path === "tour-still.jpg"));
  // The poster, the picture for shared links and a gallery photo.
  for (const photo of [jpeg(1280, 720), jpeg(1200, 630)]) {
    writeFileSync(still, photo);
    assert.throws(() => buildTourBundle(root, { listingKey: KEY }), /copy of a real photo/);
  }
  writeFileSync(still, jpeg(640, 360));
  assert.throws(() => buildTourBundle(root, { listingKey: KEY }), /960x540/);

  const read = await readManifest();
  if (typeof read === "string") return t.skip(read);
  assert.deepEqual(read(manifest).issues, [], "the site publishes what this tool makes");
  assert(read({ ...manifest, still: undefined }).issues.length > 0, "a still nobody declared");
  const poster = { sha256: manifest.poster.sha256, bytes: manifest.poster.bytes };
  const files = manifest.files.map((f) => (f.path === "tour-still.jpg" ? { ...f, ...poster } : f));
  assert.match(read({ ...manifest, files, still: { ...manifest.still, ...poster } }).issues.join(), /copy of a real photo/);
});

test("a delivery export lists its four sidecars, never the engine's, and matches the v1 schema", () => {
  const { root, godot } = build("delivery");
  assert.deepEqual(verifyExport(root).errors, []);
  const { summary } = verifyExport(root);
  assert.deepEqual(summary.sidecars.map((s) => s.path).sort(), LISTED);
  assert.deepEqual(
    summary.engineSidecars.map((s) => s.path).sort(),
    ENGINE_FILES.map((n) => `godot/${n}.br`).sort(),
  );

  const { manifest, filePathsMap } = buildTourBundle(root, { listingKey: KEY });
  assert.equal(manifest.engine.template_sha256, "a".repeat(64));
  assert.deepEqual(
    manifest.files,
    buildTourBundle(root, { listingKey: KEY, includeSidecars: true }).manifest.files,
  );
  const schema = JSON.parse(
    readFileSync(new URL("../../../contracts/mirasa.tour-bundle-1.schema.json", import.meta.url)),
  ).properties.files.items;
  const listed = manifest.files.filter((f) => f.path.endsWith(".br"));
  assert.deepEqual(listed.map((f) => f.path).sort(), LISTED);
  for (const file of listed) {
    const buf = readFileSync(filePathsMap.get(file.path));
    assert.deepEqual(Object.keys(file).sort(), [...schema.required].sort());
    assert.match(file.path, new RegExp(schema.properties.path.pattern));
    assert.equal(file.bytes, buf.length);
    assert.equal(file.sha256, sha(buf));
    assert.equal(file.content_type, "application/octet-stream");
  }
  assert.equal(new Set(manifest.files.map((f) => f.path)).size, manifest.files.length);
  const identity = [...ENGINE_FILES, "unit.desktop.pck"].reduce((sum, n) => sum + BIG[n].length, 0);
  assert.equal(
    manifest.initial_bytes,
    identity + 4 + readFileSync(path.join(godot, "index.html")).length,
    "initial_bytes must count identity files once, with the largest pack",
  );
});

test("the app's own manifest reader accepts both profiles and refuses engine sidecars", async (t) => {
  const read = await readManifest();
  if (typeof read === "string") return t.skip(read);
  for (const profile of ["standalone", "delivery"]) {
    const { root } = build(profile);
    assert.equal(verifyExport(root).ok, true);
    const { manifest, bundleSha256, canonicalManifestJson } = buildTourBundle(root, { listingKey: KEY });
    const parsed = read(JSON.parse(canonicalManifestJson));
    assert.deepEqual(parsed.issues, []);
    assert.equal(parsed.sha256, bundleSha256, "both sides must agree on the digest");
    const engine = { ...manifest.files[0], path: "godot/index.wasm.br", content_type: "application/octet-stream" };
    assert(read({ ...manifest, files: [...manifest.files, engine] }).issues.length > 0);
  }
});

test("publishing a shared-engine export waits for its engine", async () => {
  const { root } = build("delivery");
  const id = verifyExport(root).summary.sharedEngineId;
  const dry = await publishPilot({ buildDir: root, dryRun: true });
  assert.equal(dry.shared_engine_id, id);
  assert.deepEqual(dry.manifest.files.map((f) => f.path).filter((p) => p.endsWith(".br")).sort(), LISTED);
  const live = { buildDir: root, apiUrl: "http://127.0.0.1:1", token: "none", fetchImpl: () => assert.fail("sent") };
  await assert.rejects(publishPilot(live), new RegExp(`--engine-installed ${id}`));
});

test("every kind of bad sidecar or engine record is refused", () => {
  const cases = {
    "Nested encoding": (g) => writeFileSync(path.join(g, "index.br.js"), "x"),
    "Shared engine copy differs": (g) => {
      const root = path.dirname(g);
      const { engine_id } = JSON.parse(readFileSync(path.join(root, "engine_manifest.json")));
      writeFileSync(path.join(root, "engine", engine_id, "index.wasm.br"), "changed");
    },
    "trailing bytes": (g) => writeFileSync(path.join(g, "index.pck.br"),
      Buffer.concat([brotliCompressSync(BIG["index.pck"]), Buffer.from("junk")])),
    "absent from the frame": (g) => {
      const photo = jpeg(800, 600);
      writeFileSync(path.join(g, "photos", `${sha(photo)}.jpg`), photo);
    },
    "Invalid shared engine script": (g) => {
      const file = path.join(g, "index.html");
      const shell = Buffer.from(readFileSync(file, "utf8").replace("GODOT_CONFIG", "OTHER"));
      writeFileSync(file, shell);
      writeFileSync(`${file}.br`, brotliCompressSync(shell));
    },
    "Unapproved Brotli sidecar: godot/blueprint.png.br": (g) =>
      writeFileSync(path.join(g, "blueprint.png.br"), brotliCompressSync(Buffer.from("plan"))),
    "Unapproved Brotli sidecar: godot/index.pck.br.br": (g) =>
      writeFileSync(path.join(g, "index.pck.br.br"), "x"),
    "Unapproved Brotli sidecar: godot/index.pck.BR": (g) => {
      renameSync(path.join(g, "index.pck.br"), path.join(g, "moved"));
      renameSync(path.join(g, "moved"), path.join(g, "index.pck.BR"));
    },
    "no identity file: godot/index.audio.worklet.js.br": (g) =>
      rmSync(path.join(g, "index.audio.worklet.js")),
    "not a regular file: godot/index.pck.br": (g) => {
      renameSync(path.join(g, "index.pck.br"), path.join(g, "..", "elsewhere"));
      symlinkSync(path.join(g, "..", "elsewhere"), path.join(g, "index.pck.br"));
    },
    "does not decode to godot/index.pck": (g) => writeFileSync(path.join(g, "index.pck.br"), "junk"),
    "does not match godot/index.pck": (g) =>
      writeFileSync(path.join(g, "index.pck.br"), brotliCompressSync(Buffer.from("GDPC other"))),
    // Expands to 64 MB: refused at the size of the file it claims to be.
    "ERR_BUFFER_TOO_LARGE": (g) =>
      writeFileSync(path.join(g, "index.pck.br"), brotliCompressSync(Buffer.alloc(1 << 26))),
    "is not the engine this export was built with": (g) => {
      const other = Buffer.concat([BIG["index.js"], Buffer.from("//")]);
      writeFileSync(path.join(g, "index.js"), other);
      writeFileSync(path.join(g, "index.js.br"), brotliCompressSync(other));
    },
    "needs engine_manifest.json": (g) => rmSync(path.join(g, "..", "engine_manifest.json")),
    "does not match godot/index.wasm": (g) => {
      const file = path.join(g, "..", "engine_manifest.json");
      const manifest = JSON.parse(readFileSync(file));
      manifest.files["index.wasm"].br.bytes += 1;
      writeFileSync(file, JSON.stringify(manifest));
    },
    "must name its own scene pack": (g) => {
      const file = path.join(g, "index.html");
      const shell = Buffer.from(readFileSync(file, "utf8").replace(',"mainPack":"index.pck"', ""));
      writeFileSync(file, shell);
      writeFileSync(`${file}.br`, brotliCompressSync(shell));
    },
  };
  for (const [message, damage] of Object.entries(cases)) {
    const { root, godot } = build("delivery");
    damage(godot);
    const result = verifyExport(root);
    assert(!result.ok && result.errors.some((e) => e.includes(message)), `${message}: ${result.errors}`);
    assert.throws(() => buildTourBundle(root, { listingKey: KEY }), /verification failed/);
  }
});

test("Accept-Encoding is weighed, not searched", () => {
  for (const [header, want] of [
    [undefined, "identity"],
    ["", "identity"],
    ["br", "br"],
    ["gzip, deflate, br, zstd", "br"],
    ["BR;Q=0.5", "br"],
    ["br;q=0", "identity"],
    ["br;q=0.000, *", "identity"],
    ["*", "br"],
    ["*;q=0", null],
    ["br;q=0, identity;q=0", null],
    ["*;q=0, br", "br"],
    ["*;q=0, identity", "identity"],
    ["identity", "identity"],
    ["identity;q=1, br;q=0.4", "identity"],
    ["identity;q=0.4, br;q=0.8", "br"],
    ["identity;q=0, br;q=0.1", "br"],
    ["gzip", "identity"],
    ["br;q=nonsense", "identity"],
    ["brotli, xbr", "identity"],
  ]) {
    assert.equal(chooseEncoding(header, true), want, String(header));
  }
  assert.equal(chooseEncoding("br", false), "identity");
  assert.equal(chooseEncoding("br, identity;q=0", false), null);
});

test("local HTTP matrix", async (t) => {
  const { root } = build("delivery");
  const delivery = createDeliveryServer(root);
  const origin = new URL(await delivery.listen());
  t.after(() => delivery.close());
  // node:http adds no Accept-Encoding, sends paths as written and decodes nothing.
  const get = (target, headers = {}, method = "GET") =>
    new Promise((resolve, reject) => {
      request({ host: origin.hostname, port: origin.port, path: target, method, headers }, (res) => {
        const parts = [];
        res.on("data", (part) => parts.push(part));
        res.on("end", () =>
          resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }),
        );
      })
        .on("error", reject)
        .end();
    });
  const { engine_id: id } = JSON.parse(readFileSync(path.join(root, "engine_manifest.json")));
  const targets = [
    ["/tour/index.pck", BIG["index.pck"], "application/octet-stream", "private, no-store"],
    ...ENGINE_FILES.map((name) => [
      `/engine/${id}/${name}`,
      BIG[name],
      name.endsWith(".wasm") ? "application/wasm" : "application/javascript",
      "public, max-age=31536000, immutable",
    ]),
  ];

  for (const [target, identity, type, cache] of targets) {
    const plain = await get(target);
    const small = await get(target, { "accept-encoding": "gzip, br" });
    assert.equal(plain.status, 200);
    assert.equal(plain.headers["content-encoding"], undefined);
    assert(plain.body.equals(identity));
    assert.equal(small.headers["content-encoding"], "br", "encoded exactly once");
    // One decode gives the original, so nothing compressed it a second time.
    assert(brotliDecompressSync(small.body).equals(identity));
    assert(small.body.length < identity.length);
    for (const res of [plain, small]) {
      assert.equal(res.headers["content-type"], type);
      assert.equal(res.headers["cache-control"], cache);
      assert.equal(res.headers.vary, "Accept-Encoding");
      assert.equal(res.headers["x-content-type-options"], "nosniff");
      assert.equal(Number(res.headers["content-length"]), res.body.length);
      assert.equal(res.headers.etag, `"${sha(res.body)}"`);
    }

    const head = await get(target, { "accept-encoding": "br" }, "HEAD");
    assert.equal(head.body.length, 0);
    assert.equal(head.headers["content-length"], small.headers["content-length"]);
    assert.equal(head.headers["content-encoding"], "br");

    // A validator only matches the representation it came from.
    const again = { "accept-encoding": "br", "if-none-match": small.headers.etag };
    const unchanged = await get(target, again);
    assert.equal(unchanged.status, 304);
    assert.equal(unchanged.body.length, 0);
    assert.equal(unchanged.headers.vary, "Accept-Encoding");
    assert.equal((await get(target, { "if-none-match": small.headers.etag })).status, 200);
    assert.equal((await get(target, { ...again, "if-none-match": plain.headers.etag })).status, 200);
    assert.equal((await get(target, { "if-none-match": plain.headers.etag })).status, 304);

    const part = await get(target, { "accept-encoding": "br", range: "bytes=4-19" });
    assert.equal(part.status, 206);
    assert.equal(part.headers["content-encoding"], undefined);
    assert.equal(part.headers["content-range"], `bytes 4-19/${identity.length}`);
    assert(part.body.equals(identity.subarray(4, 20)));
    const tail = await get(target, { range: "bytes=-5" });
    assert(tail.body.equals(identity.subarray(-5)));
    const past = await get(target, { range: `bytes=${identity.length}-` });
    assert.equal(past.status, 416);
    assert.equal(past.headers["content-range"], `bytes */${identity.length}`);
    const stale = await get(target, { range: "bytes=0-3", "if-range": '"old"' });
    assert.equal(stale.status, 200);

    const refused = await get(target, { "accept-encoding": "*;q=0" });
    assert.equal(refused.status, 406);
    assert.equal(refused.headers["cache-control"], "no-store");
    assert.equal((await get(target, {}, "POST")).status, 405);
  }

  // A file without a sidecar is served as it is.
  const plan = await get("/tour/blueprint.png", { "accept-encoding": "br" });
  assert.equal(plan.headers["content-encoding"], undefined);
  assert.equal(plan.body.toString(), "plan");

  for (const target of [
    "/tour/index.pck.br",
    `/engine/${id}/index.wasm.br`,
    `/engine/${id}/index.pck`,
    `/engine/${"0".repeat(64)}/index.js`,
    `/engine/${id.toUpperCase()}/index.js`,
    `/engine/${id}/../${id}/index.js`,
    `/engine/${id}/index%2ejs`,
    "/tour/../engine_manifest.json",
    "/tour/engine_manifest.json",
    "/engine_manifest.json",
    "/bundle.json",
    "/",
  ]) {
    const res = await get(target, { "accept-encoding": "br" });
    assert.equal(res.status, 404, target);
    assert.equal(res.headers["cache-control"], "no-store");
  }
});
