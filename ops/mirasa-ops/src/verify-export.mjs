/**
 * `mirasa-ops verify-export <buildDir>` (§7.2):
 * Fails closed on missing/empty Godot files, photo EXIF/GPS/XMP/IPTC/COM metadata,
 * digest mismatches, `unit_frame.json` site.id disagreements, unpaired GPU packs,
 * invalid Brotli sidecars, mismatched shared engine manifests, or bad poster/og/video.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliDecompress, brotliDecompressSync } from "node:zlib";
import { inspectJpegMetadata, inspectMp4File, inspectMp4FileAsync } from "./jpeg-metadata.mjs";

const brotliDecompressAsync = promisify(brotliDecompress);

const REQUIRED_GODOT_FILES = ["index.html", "index.js", "index.wasm", "index.pck", "blueprint.png"];

// The four files every export built from one Godot template has in common.
export const ENGINE_FILES = [
  "index.audio.position.worklet.js",
  "index.audio.worklet.js",
  "index.js",
  "index.wasm",
];

// A browser loads one scene pack; GPU variants come as a pair or not at all.
export const PACK_VARIANTS = ["unit.desktop.pck", "unit.mobile.pck"];
export const PACK_FILES = ["index.pck", ...PACK_VARIANTS];

// Listing sidecars match `app/src/lib/storage/bundle.ts`.
export const LISTING_SIDECAR_SOURCES = ["index.html", ...PACK_FILES];
const SIDECAR_SOURCES = new Set([...LISTING_SIDECAR_SOURCES, ...ENGINE_FILES]);

const BACKDROP_RE = /<img id="tour-backdrop"[^>]*\ssrc="(photos\/[0-9a-f]{64}\.jpg)"/;
const SHARED_ENGINE_RE = /\/engine\/([0-9a-f]{64})\/index\b/g;
const SHA256_PHOTO_FILENAME_RE = /^([0-9a-f]{64})\.jpg$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PHOTO_SRC_RE = /^photos\/([0-9a-f]{64})\.jpg$/;
const VERIFY_CONCURRENCY = 6;
const MiB = 1024 * 1024;

// Per-verification cache shared with `bundle.mjs` so no file is read or hashed twice.
const verifiedCaches = new WeakMap();
export const getVerifiedFileCache = (verification) => verifiedCaches.get(verification) ?? null;

export async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  let failure;
  const worker = async () => {
    while (!failure && next < items.length) {
      const idx = next++;
      try {
        results[idx] = await fn(items[idx], idx);
      } catch (error) {
        // Stop scheduling PUTs and drain the other in-flight requests before reporting failure.
        failure ??= { error };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  if (failure) throw failure.error;
  return results;
}

const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

function regularFileSize(filePath) {
  try {
    const st = lstatSync(filePath);
    return st.isFile() && !st.isSymbolicLink() ? st.size : -1;
  } catch {
    return -1;
  }
}

const isRegularFile = (filePath) => regularFileSize(filePath) >= 0;

function getFileDigestSync(cache, filePath, jpeg = false) {
  const existing = cache.files.get(filePath);
  if (existing && (!jpeg || existing.jpeg)) return existing;
  const buf = readFileSync(filePath);
  const entry = { bytes: buf.byteLength, sha256: sha256Hex(buf), ...(jpeg ? { jpeg: inspectJpegMetadata(buf) } : {}) };
  cache.files.set(filePath, entry);
  return entry;
}

/** The engine id: SHA-256 of canonical JSON mapping each engine file to its digest. */
export function engineId(digests) {
  const pairs = ENGINE_FILES.map((name) => `${JSON.stringify(name)}:${JSON.stringify(digests[name])}`);
  return sha256Hex(Buffer.from(`{${pairs.join(",")}}`, "utf8"));
}

function verifyPacks(godotDir, godotEntries, errors) {
  const sizes = {};
  for (const name of godotEntries) {
    if (!name.toLowerCase().endsWith(".pck")) continue;
    const size = regularFileSize(path.join(godotDir, name));
    if (!PACK_FILES.includes(name)) errors.push(`Unknown scene pack: godot/${name}`);
    else if (size < 0) errors.push(`Scene pack is not a regular file: godot/${name}`);
    else if (size === 0) {
      if (name !== "index.pck") errors.push(`Scene pack is empty: godot/${name}`);
    } else sizes[name] = size;
  }
  const variants = PACK_VARIANTS.filter((name) => name in sizes);
  if (variants.length === 1) {
    errors.push(`The GPU scene packs come as a pair, found only godot/${variants[0]}`);
  }
  return sizes;
}

/** What one first visit downloads at most, before transfer encoding (never a sum of packs). */
export function initialPayload(godotDir, shellText) {
  const size = (name) => Math.max(0, regularFileSize(path.join(godotDir, name)));
  const shell =
    shellText ??
    (isRegularFile(path.join(godotDir, "index.html"))
      ? readFileSync(path.join(godotDir, "index.html"), "utf8")
      : "");
  const backdrop = BACKDROP_RE.exec(shell)?.[1];
  return (
    ["index.html", "blueprint.png", ...ENGINE_FILES, ...(backdrop ? [backdrop] : [])]
      .reduce((sum, name) => sum + size(name), 0) + Math.max(...PACK_FILES.map(size))
  );
}

const isListingSidecar = (sidecar) => LISTING_SIDECAR_SOURCES.includes(path.basename(sidecar.identity));

function parseBrotliResult(encoded, result) {
  if (result.engine.bytesWritten !== encoded.byteLength) throw new Error("trailing bytes");
  return {
    encodedBytes: encoded.byteLength,
    encodedSha256: sha256Hex(encoded),
    decodedBytes: result.buffer.byteLength,
    decodedSha256: sha256Hex(result.buffer),
  };
}

function verifyDelivery(buildRoot, godotDir, godotEntries, errors, cache) {
  const sidecars = [];
  let work = 0;
  const digests = {};

  for (const name of [...ENGINE_FILES, "index.html", ...PACK_FILES]) {
    const full = path.join(godotDir, name);
    const size = regularFileSize(full);
    if (size < 0) continue;
    if (size > 256 * MiB) {
      errors.push(`Object exceeds staging limit: godot/${name}`);
      return { sidecars, sharedEngineId: null };
    }
    if (ENGINE_FILES.includes(name)) digests[name] = getFileDigestSync(cache, full).sha256;
  }

  for (const name of godotEntries) {
    if (/\.(?:br|gz|zst)\./i.test(name)) errors.push(`Nested encoding: godot/${name}`);
    if (!name.toLowerCase().endsWith(".br")) continue;
    const label = `godot/${name}`;
    const source = name.slice(0, -3);
    const full = path.join(godotDir, name);
    const identityPath = path.join(godotDir, source);
    if (!name.endsWith(".br") || !SIDECAR_SOURCES.has(source)) {
      errors.push(`Unapproved Brotli sidecar: ${label}`);
      continue;
    }
    const inputBytes = regularFileSize(full);
    if (inputBytes < 0) {
      errors.push(`Brotli sidecar is not a regular file: ${label}`);
      continue;
    }
    const outputBytes = regularFileSize(identityPath);
    if (outputBytes < 0) {
      errors.push(`Brotli sidecar has no identity file: ${label}`);
      continue;
    }
    if (LISTING_SIDECAR_SOURCES.includes(source)) work += inputBytes + outputBytes;
    if (!inputBytes || inputBytes > 64 * MiB || outputBytes > 128 * MiB || work > 512 * MiB) {
      errors.push(`Brotli sidecar exceeds publication limits: ${label}`);
      continue;
    }

    const identity = getFileDigestSync(cache, identityPath);
    let decoded = cache.sidecars.get(full);
    if (!decoded) {
      const encoded = readFileSync(full);
      try {
        decoded = parseBrotliResult(
          encoded,
          brotliDecompressSync(encoded, { maxOutputLength: outputBytes + 1, info: true }),
        );
      } catch (err) {
        decoded = { error: err.code ?? err.message };
      }
    }
    if (decoded.error) {
      errors.push(`Brotli sidecar does not decode to godot/${source}: ${label} (${decoded.error})`);
      continue;
    }
    if (decoded.decodedBytes !== identity.bytes || decoded.decodedSha256 !== identity.sha256) {
      errors.push(`Brotli sidecar does not match godot/${source}: ${label}`);
      continue;
    }
    cache.files.set(full, { bytes: decoded.encodedBytes, sha256: decoded.encodedSha256 });
    sidecars.push({
      path: label,
      identity: `godot/${source}`,
      bytes: decoded.encodedBytes,
      sha256: decoded.encodedSha256,
      identity_bytes: identity.bytes,
    });
  }

  let sharedEngineId = null;
  const shell = cache.shell;
  const refs = [...shell.matchAll(SHARED_ENGINE_RE)];
  const wanted = new Set(refs.map((match) => match[1]));
  if (refs.length !== (shell.match(/\/engine\//g)?.length ?? 0)) {
    errors.push("Malformed shared engine reference");
  }
  if (wanted.size === 0) return { sidecars, sharedEngineId };
  if (wanted.size > 1) {
    errors.push("The shell refers to more than one shared engine");
    return { sidecars, sharedEngineId };
  }
  [sharedEngineId] = wanted;
  const missing = ENGINE_FILES.filter((name) => !digests[name]);
  if (missing.length > 0) {
    errors.push(`Shared engine files missing from godot/: ${missing.join(", ")}`);
    return { sidecars, sharedEngineId };
  }
  if (engineId(digests) !== sharedEngineId) {
    errors.push("The shell's shared engine is not the engine this export was built with");
  }
  const configs = [...shell.matchAll(/^const GODOT_CONFIG = (\{.*\});$/gm)];
  let config;
  try {
    if (configs.length === 1) config = JSON.parse(configs[0][1]);
  } catch {
    // Refused below.
  }
  if (
    config?.executable !== `/engine/${sharedEngineId}/index` ||
    shell.split(`<script src="/engine/${sharedEngineId}/index.js"></script>`).length !== 2
  ) {
    errors.push("Invalid shared engine script or executable");
  }
  if (!PACK_FILES.includes(config?.mainPack) || !isRegularFile(path.join(godotDir, config.mainPack))) {
    errors.push("A shared-engine shell must name its own scene pack (mainPack index.pck)");
  }
  const manifestPath = path.join(buildRoot, "engine_manifest.json");
  if (!isRegularFile(manifestPath)) {
    errors.push("A shared-engine export needs engine_manifest.json");
    return { sidecars, sharedEngineId };
  }
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  } catch (err) {
    errors.push(`Failed to parse engine_manifest.json: ${err.message}`);
    return { sidecars, sharedEngineId };
  }
  if (
    manifest?.schema !== "mirasa.engine/1" ||
    manifest.engine_id !== sharedEngineId ||
    !SHA256_RE.test(manifest.template_sha256 ?? "") ||
    JSON.stringify(Object.keys(manifest.files ?? {}).sort()) !== JSON.stringify(ENGINE_FILES)
  ) {
    errors.push("engine_manifest.json does not describe the shell's engine");
    return { sidecars, sharedEngineId };
  }
  const shared = path.join(buildRoot, "engine", sharedEngineId);
  if (![path.dirname(shared), shared].every((dir) => existsSync(dir) && lstatSync(dir).isDirectory())) {
    errors.push("Shared engine folder missing or linked");
    return { sidecars, sharedEngineId };
  }
  for (const name of ENGINE_FILES) {
    const entry = manifest.files[name];
    const sidecar = sidecars.find((s) => s.identity === `godot/${name}`);
    if (
      entry?.sha256 !== digests[name] ||
      entry.bytes !== regularFileSize(path.join(godotDir, name)) ||
      !sidecar ||
      entry.br?.sha256 !== sidecar.sha256 ||
      entry.br.bytes !== sidecar.bytes
    ) {
      errors.push(`engine_manifest.json does not match godot/${name}`);
      continue;
    }
    for (const [file, info] of [[name, entry], [`${name}.br`, entry.br]]) {
      const copy = path.join(shared, file);
      if (regularFileSize(copy) !== info.bytes || getFileDigestSync(cache, copy).sha256 !== info.sha256) {
        errors.push(`Shared engine copy differs from godot/${file}`);
      }
    }
  }
  return { sidecars, sharedEngineId, templateSha256: manifest.template_sha256 };
}

/** Resolve either a build root (containing `godot/`) OR a direct `godot/` export directory. */
export function resolveExportDirectories(inputDir) {
  const absInput = path.resolve(inputDir);
  if (!existsSync(absInput)) throw new Error(`Export directory does not exist: ${absInput}`);
  const directGodot =
    (existsSync(path.join(absInput, "index.html")) ||
      existsSync(path.join(absInput, "index.wasm")) ||
      path.basename(absInput) === "godot") &&
    !existsSync(path.join(absInput, "godot"));
  return directGodot
    ? { buildRoot: path.dirname(absInput), godotDir: absInput, isDirectGodotDir: true }
    : { buildRoot: absInput, godotDir: path.join(absInput, "godot"), isDirectGodotDir: false };
}

const emptyFailure = (buildRoot, godotDir, errors, missingFiles = []) => ({
  ok: false,
  errors,
  warnings: [],
  summary: {
    buildRoot,
    godotDir,
    siteId: null,
    photoCount: 0,
    initialBytes: 0,
    missingFiles,
    digestMismatches: [],
    metadataViolations: [],
  },
});

function runVerification(buildRoot, godotDir, cache) {
  const errors = [];
  const warnings = [];
  const missingFiles = [];
  const digestMismatches = [];
  const metadataViolations = [];
  const godotEntries = readdirSync(godotDir).sort();

  for (const rel of REQUIRED_GODOT_FILES) {
    const size = regularFileSize(path.join(godotDir, rel));
    if (size < 0) {
      missingFiles.push(`godot/${rel}`);
      errors.push(`Missing required export file: godot/${rel}`);
    } else if (size === 0) {
      errors.push(`Required export file is empty: godot/${rel}`);
    }
  }

  const packs = verifyPacks(godotDir, godotEntries, errors);
  const { sidecars, sharedEngineId, templateSha256 } = verifyDelivery(buildRoot, godotDir, godotEntries, errors, cache);
  const initialBytes = errors.length ? 0 : initialPayload(godotDir, cache.shell);

  const loadFrame = (relPath) => {
    const full = path.join(buildRoot, relPath);
    if (!isRegularFile(full)) return null;
    try {
      return JSON.parse(readFileSync(full, "utf8"));
    } catch (err) {
      errors.push(`Failed to parse ${relPath}: ${err.message}`);
      return null;
    }
  };
  const nativeFrame = loadFrame(path.join("MirasaAAA", "unit_frame.json"));
  const webFrame = loadFrame(path.join("web", "unit_frame.json"));
  if (nativeFrame && webFrame && nativeFrame?.site?.id !== webFrame?.site?.id) {
    errors.push(
      `site.id mismatch between MirasaAAA/unit_frame.json (${nativeFrame?.site?.id}) and web/unit_frame.json (${webFrame?.site?.id})`,
    );
  }
  const unitFrame = (cache.unitFrame = nativeFrame ?? webFrame);
  const siteId = unitFrame?.site?.id ?? null;

  // Verify unit.photos[] and godot/photos/ using single-pass cache
  const verifiedPhotoFiles = new Set();
  const resolvedPhotosDir = path.resolve(path.join(godotDir, "photos"));
  if (unitFrame && Array.isArray(unitFrame.photos)) {
    const validViews = new Set(
      Array.isArray(unitFrame.views) ? unitFrame.views.map((v) => (Array.isArray(v) ? v[0] : v?.id)) : [],
    );
    for (const photo of unitFrame.photos) {
      const src = typeof photo?.src === "string" ? photo.src : "";
      const match = PHOTO_SRC_RE.exec(src);
      if (!match) {
        digestMismatches.push({ src, reason: "unit.photos[].src must match photos/<64-hex>.jpg" });
        errors.push(`Invalid unit.photos[].src format: ${src}`);
        continue;
      }
      const expectedSha = match[1];
      const photoPath = path.join(godotDir, src);
      if (!photoPath.startsWith(resolvedPhotosDir + path.sep) || !isRegularFile(photoPath)) {
        missingFiles.push(`godot/${src}`);
        errors.push(`Referenced gallery photo missing: godot/${src}`);
        continue;
      }
      const info = getFileDigestSync(cache, photoPath, true);
      if (info.sha256 !== expectedSha) {
        digestMismatches.push({ src, expected: expectedSha, actual: info.sha256 });
        errors.push(`Photo digest mismatch for godot/${src}: expected ${expectedSha}, got ${info.sha256}`);
      }
      if (photo.view && validViews.size > 0 && !validViews.has(photo.view)) {
        errors.push(`Photo ${src} references unknown view '${photo.view}' not in unit.views`);
      }
      verifiedPhotoFiles.add(`${expectedSha}.jpg`);
    }
  }

  const photosDir = path.join(godotDir, "photos");
  let photoCount = 0;
  if (existsSync(photosDir)) {
    for (const entry of readdirSync(photosDir).sort()) {
      if (entry.startsWith(".")) continue;
      const fullPath = path.join(photosDir, entry);
      if (!isRegularFile(fullPath)) {
        errors.push(`Disallowed symlink or non-file in godot/photos/: ${entry}`);
        continue;
      }
      photoCount += 1;
      if (!verifiedPhotoFiles.has(entry)) errors.push(`Gallery photo is absent from the frame: ${entry}`);
      const info = getFileDigestSync(cache, fullPath, true);
      const nameMatch = SHA256_PHOTO_FILENAME_RE.exec(entry);
      if (!nameMatch) {
        digestMismatches.push({ file: `godot/photos/${entry}`, reason: "Filename must be <64-hex-sha256>.jpg" });
        errors.push(`Gallery photo filename is not a SHA-256 JPEG digest: godot/photos/${entry}`);
      } else if (nameMatch[1] !== info.sha256) {
        digestMismatches.push({ file: `godot/photos/${entry}`, expected: nameMatch[1], actual: info.sha256 });
        errors.push(`Gallery photo SHA-256 mismatch for godot/photos/${entry}: actual ${info.sha256}`);
      }
      if (!info.jpeg.validJpeg || info.jpeg.hasForbiddenMetadata) {
        metadataViolations.push({ file: `godot/photos/${entry}`, findings: info.jpeg.findings });
        const prefix = info.jpeg.validJpeg ? "Metadata violation" : "Invalid JPEG";
        errors.push(`${prefix} in godot/photos/${entry}: ${info.jpeg.findings.join("; ")}`);
      }
    }
  } else {
    warnings.push("No godot/photos/ directory found");
  }

  for (const file of ["poster.jpg", "tour-still.jpg", "og.jpg"]) {
    const full = path.join(buildRoot, file);
    if (!isRegularFile(full)) continue;
    const { jpeg: check } = getFileDigestSync(cache, full, true);
    if (!check.validJpeg || check.hasForbiddenMetadata) {
      metadataViolations.push({ file, findings: check.findings });
      errors.push(`Metadata/format violation in ${file}: ${check.findings.join("; ")}`);
    }
    if (file === "og.jpg" && (check.width !== 1200 || check.height !== 630)) {
      errors.push(`og.jpg must be 1200x630, got ${check.width}x${check.height}`);
    }
  }

  const videoPath = path.join(buildRoot, "video", "walkthrough-720p.mp4");
  if (isRegularFile(videoPath)) {
    const videoCheck = (cache.mp4 ??= inspectMp4File(videoPath, { useFfprobe: true }));
    if (!videoCheck.validMp4 || !videoCheck.fastStart || !videoCheck.audioStripped || videoCheck.findings.length > 0) {
      errors.push(`Video verification failed (video/walkthrough-720p.mp4): ${videoCheck.findings.join("; ")}`);
    }
  }

  const result = {
    ok: errors.length === 0,
    errors,
    warnings,
    summary: {
      buildRoot,
      godotDir,
      siteId,
      photoCount,
      initialBytes,
      packs,
      sidecars: sidecars.filter(isListingSidecar),
      engineSidecars: sidecars.filter((s) => !isListingSidecar(s)),
      sharedEngineId,
      templateSha256,
      missingFiles,
      digestMismatches,
      metadataViolations,
    },
  };
  verifiedCaches.set(result, cache);
  return result;
}

function createCache(godotDir) {
  const shellPath = path.join(godotDir, "index.html");
  const shellBuf = isRegularFile(shellPath) ? readFileSync(shellPath) : null;
  const files = new Map();
  if (shellBuf) files.set(shellPath, { bytes: shellBuf.byteLength, sha256: sha256Hex(shellBuf) });
  return { shell: shellBuf ? shellBuf.toString("utf8") : "", files, sidecars: new Map(), unitFrame: null, mp4: null };
}

function resolveOrFail(buildDir) {
  try {
    const dirs = resolveExportDirectories(buildDir);
    if (!existsSync(dirs.godotDir)) {
      return { fail: emptyFailure(dirs.buildRoot, dirs.godotDir, [`Missing godot/ export directory at ${dirs.godotDir}`], ["godot/"]) };
    }
    return { dirs };
  } catch (err) {
    return { fail: emptyFailure(path.resolve(buildDir), null, [err instanceof Error ? err.message : String(err)]) };
  }
}

export function verifyExport(buildDir) {
  const { dirs, fail } = resolveOrFail(buildDir);
  return fail ?? runVerification(dirs.buildRoot, dirs.godotDir, createCache(dirs.godotDir));
}

/** Parallel async verifier: hashes files, decompresses Brotli on libuv threads, and runs ffprobe concurrently. */
export async function verifyExportAsync(buildDir) {
  const { dirs, fail } = resolveOrFail(buildDir);
  if (fail) return fail;
  const { buildRoot, godotDir } = dirs;
  const cache = createCache(godotDir);
  const tasks = [];
  const seen = new Set(cache.files.keys());

  const queueFile = (filePath, jpeg = false) => {
    if (seen.has(filePath) || !isRegularFile(filePath)) return;
    seen.add(filePath);
    tasks.push(async () => {
      const buf = await readFile(filePath);
      cache.files.set(filePath, { bytes: buf.byteLength, sha256: sha256Hex(buf), ...(jpeg ? { jpeg: inspectJpegMetadata(buf) } : {}) });
    });
  };

  let work = 0;
  for (const name of readdirSync(godotDir).sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(godotDir, name);
    if (name.endsWith(".br")) {
      const source = name.slice(0, -3);
      if (!SIDECAR_SOURCES.has(source)) continue;
      const inputBytes = regularFileSize(full);
      const outputBytes = regularFileSize(path.join(godotDir, source));
      if (inputBytes <= 0 || outputBytes < 0) continue;
      if (LISTING_SIDECAR_SOURCES.includes(source)) work += inputBytes + outputBytes;
      if (inputBytes > 64 * MiB || outputBytes > 128 * MiB || work > 512 * MiB) continue;
      tasks.push(async () => {
        const encoded = await readFile(full);
        try {
          cache.sidecars.set(
            full,
            parseBrotliResult(encoded, await brotliDecompressAsync(encoded, { maxOutputLength: outputBytes + 1, info: true })),
          );
        } catch (err) {
          cache.sidecars.set(full, { error: err.code ?? err.message });
        }
      });
    } else if (regularFileSize(full) <= 256 * MiB) {
      queueFile(full);
    }
  }

  const engineRefs = new Set([...cache.shell.matchAll(SHARED_ENGINE_RE)].map((m) => m[1]));
  if (engineRefs.size === 1) {
    const sharedDir = path.join(buildRoot, "engine", [...engineRefs][0]);
    if (existsSync(sharedDir)) {
      for (const name of ENGINE_FILES) {
        queueFile(path.join(sharedDir, name));
        queueFile(path.join(sharedDir, `${name}.br`));
      }
    }
  }

  const photosDir = path.join(godotDir, "photos");
  if (existsSync(photosDir)) {
    for (const entry of readdirSync(photosDir).sort()) {
      if (!entry.startsWith(".")) queueFile(path.join(photosDir, entry), true);
    }
  }
  for (const file of ["poster.jpg", "tour-still.jpg", "og.jpg"]) queueFile(path.join(buildRoot, file), true);

  const videoPath = path.join(buildRoot, "video", "walkthrough-720p.mp4");
  if (isRegularFile(videoPath)) {
    queueFile(videoPath);
    tasks.push(async () => {
      cache.mp4 = await inspectMp4FileAsync(videoPath, { useFfprobe: true });
    });
  }

  await mapLimit(tasks, VERIFY_CONCURRENCY, (task) => task());
  return runVerification(buildRoot, godotDir, cache);
}
