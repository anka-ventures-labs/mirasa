/**
 * Release one Godot engine to `public/engine/<engineId>/`, where every tour can load it.
 *
 *   node scripts/release-engine.mjs <BUILD/delivery> --template-sha256 <hex> [--write]
 *
 * The folder is a delivery export (`foundation/export_web.py --profile delivery`) that you
 * made yourself from a clean checkout and the pinned template. Never pass one received from
 * somebody else: these files are public, cached for a year and run in every visitor's browser.
 *
 * Without `--write` it only checks the export and reports what it would store. Objects are
 * written once: anything already stored must be byte-identical, and nothing is ever replaced
 * or removed, so older engines stay available for rollback. `inventory.json` goes last and is
 * what approves the engine.
 *
 * Reads S3_ENDPOINT, S3_REGION, S3_FORCE_PATH_STYLE, S3_BUCKET_PUBLIC, S3_ACCESS_KEY_ID and
 * S3_SECRET_ACCESS_KEY.
 */
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { brotliDecompressSync } from "node:zlib";

const JS = "application/javascript";
// In canonical (sorted) order: the engine ID depends on it.
const ENGINE_FILES = [
  ["index.audio.position.worklet.js", JS],
  ["index.audio.worklet.js", JS],
  ["index.js", JS],
  ["index.wasm", "application/wasm"],
];
const SHA256_RE = /^[0-9a-f]{64}$/;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const facts = (bytes) => ({ bytes: bytes.byteLength, sha256: sha256(bytes) });

function readRegularFile(file, limit) {
  const stat = lstatSync(file);
  if (!stat.isFile()) throw new Error(`Not a regular file: ${file}`);
  if (!stat.size || stat.size > limit) throw new Error(`Invalid file size: ${file}`);
  return readFileSync(file);
}

function decodesTo(encoded, identity) {
  try {
    const { buffer, engine } = brotliDecompressSync(encoded, {
      maxOutputLength: identity.byteLength + 1,
      info: true,
    });
    // Node ignores bytes after the end of the stream. A browser may not.
    return engine.bytesWritten === encoded.byteLength && buffer.equals(identity);
  } catch {
    return false;
  }
}

/** Read a delivery export and prove that its manifest describes exactly these files. */
export function readEngineExport(dir, templateSha256) {
  if (!SHA256_RE.test(templateSha256 ?? "")) {
    throw new Error("--template-sha256 must be the digest of the pinned template archive");
  }
  const manifest = JSON.parse(readRegularFile(path.join(dir, "engine_manifest.json"), 64 * 1024).toString("utf8"));
  if (!SHA256_RE.test(manifest?.engine_id ?? "")) throw new Error("engine_manifest.json has no engine_id");
  // A malformed write-once approval cannot be repaired by a second release.
  const { version, quality, lgwin } = manifest.brotli ?? {};
  if (typeof manifest.godot_version !== "string" || !manifest.godot_version || manifest.godot_version.length > 120 ||
      typeof version !== "string" || !version || version.length > 40 ||
      !Number.isInteger(quality) || quality < 0 || quality > 11 ||
      !Number.isInteger(lgwin) || lgwin < 10 || lgwin > 24) {
    throw new Error("Invalid engine or Brotli version and parameters");
  }

  const folder = path.join(dir, "engine", manifest.engine_id);
  for (const link of [path.join(dir, "engine"), folder]) {
    if (!lstatSync(link).isDirectory()) throw new Error(`Not a real folder: ${link}`);
  }
  const wanted = ENGINE_FILES.flatMap(([name]) => [name, `${name}.br`]).sort();
  if (!isDeepStrictEqual(readdirSync(folder).sort(), wanted)) {
    throw new Error(`${folder} must hold exactly: ${wanted.join(", ")}`);
  }

  const files = {};
  const objects = [];
  for (const [name, contentType] of ENGINE_FILES) {
    const identity = readRegularFile(path.join(folder, name), 128 * 1024 * 1024);
    const br = readRegularFile(path.join(folder, `${name}.br`), 64 * 1024 * 1024);
    if (!decodesTo(br, identity)) throw new Error(`${name}.br does not decode to ${name}`);
    files[name] = { ...facts(identity), content_type: contentType, br: facts(br) };
    objects.push({ name, body: identity, contentType });
    // Stored as plain bytes. The app adds the original type and Content-Encoding.
    objects.push({ name: `${name}.br`, body: br, contentType: "application/octet-stream" });
  }

  const engineId = sha256(
    JSON.stringify(Object.fromEntries(ENGINE_FILES.map(([name]) => [name, files[name].sha256]))),
  );
  const record = {
    schema: "mirasa.engine/1",
    engine_id: engineId,
    godot_version: String(manifest.godot_version),
    template_sha256: templateSha256,
    brotli: { version, quality, lgwin },
    files,
  };
  if (!isDeepStrictEqual(record, manifest)) {
    throw new Error("engine_manifest.json does not match the engine files or the pinned template");
  }
  return { record, objects };
}

/** `store.get(key)` returns the stored bytes or null; `store.putNew` must not overwrite. */
export async function releaseEngine({ dir, templateSha256, store, write = false, log = () => {} }) {
  const { record, objects } = readEngineExport(dir, templateSha256);
  const prefix = `public/engine/${record.engine_id}/`;
  const approval = {
    name: "inventory.json",
    body: Buffer.from(`${JSON.stringify(record, null, 2)}\n`),
    contentType: "application/json; charset=utf-8",
  };

  // Look at everything before writing anything.
  const missing = [];
  for (const object of [...objects, approval]) {
    const stored = await store.get(prefix + object.name);
    if (stored && !stored.equals(object.body)) {
      throw new Error(`${prefix}${object.name} is already stored with other bytes. Nothing was written.`);
    }
    if (!stored) missing.push(object);
    log(`${stored ? "stored " : "missing"} ${prefix}${object.name} (${object.body.byteLength} bytes)`);
  }
  if (write) {
    for (const object of missing) {
      if (object !== approval) await store.putNew(prefix + object.name, object.body, object.contentType);
    }
    for (const object of objects) {
      const stored = await store.get(prefix + object.name);
      if (!stored?.equals(object.body)) {
        throw new Error(`${prefix}${object.name} did not read back. The engine is not approved.`);
      }
    }
    if (missing.includes(approval)) {
      await store.putNew(prefix + approval.name, approval.body, approval.contentType);
      if (!(await store.get(prefix + approval.name))?.equals(approval.body)) {
        throw new Error("Engine approval did not read back");
      }
    }
  }
  return { engineId: record.engine_id, written: write ? missing.map((object) => object.name) : [] };
}

async function s3Store(env) {
  const { GetObjectCommand, PutObjectCommand, S3Client } = await import("@aws-sdk/client-s3");
  const Bucket = env.S3_BUCKET_PUBLIC?.trim() || "mirasa-public";
  const endpoint = env.S3_ENDPOINT?.trim() || undefined;
  const pathStyle = env.S3_FORCE_PATH_STYLE?.trim().toLowerCase();
  const client = new S3Client({
    region: env.S3_REGION?.trim() || "us-east-1",
    endpoint,
    forcePathStyle: pathStyle ? ["1", "true"].includes(pathStyle) : Boolean(endpoint),
    credentials: env.S3_ACCESS_KEY_ID
      ? { accessKeyId: env.S3_ACCESS_KEY_ID, secretAccessKey: env.S3_SECRET_ACCESS_KEY ?? "" }
      : undefined,
  });
  return {
    async get(Key) {
      try {
        const out = await client.send(new GetObjectCommand({ Bucket, Key }));
        if (out.ContentEncoding) throw new Error(`${Key} has a stored content encoding`);
        return Buffer.from(await out.Body.transformToByteArray());
      } catch (err) {
        if (err?.$metadata?.httpStatusCode === 404) return null;
        throw err;
      }
    },
    async putNew(Key, Body, ContentType) {
      await client.send(new PutObjectCommand({ Bucket, Key, Body, ContentType, IfNoneMatch: "*" }));
    },
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: { "template-sha256": { type: "string" }, write: { type: "boolean", default: false } },
  });
  if (positionals.length !== 1) {
    throw new Error("Usage: release-engine.mjs <BUILD/delivery> --template-sha256 <hex> [--write]");
  }
  const { engineId, written } = await releaseEngine({
    dir: path.resolve(positionals[0]),
    templateSha256: values["template-sha256"],
    store: await s3Store(process.env),
    write: values.write,
    log: console.log,
  });
  console.log(
    values.write
      ? `Approved engine ${engineId} (${written.length} objects written).`
      : `Checked engine ${engineId}. Nothing was written: add --write to release it.`,
  );
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((err) => {
    console.error(err instanceof Error ? err.message : err);
    process.exitCode = 1;
  });
}
