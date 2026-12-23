/**
 * `mirasa-ops verify-export <buildDir>` (§7.2):
 * Fails closed if:
 * - Any required Godot Web export file (`index.html`, `index.js`, `index.wasm`, `index.pck`, `blueprint.png`) is missing/empty.
 * - Any image under `godot/photos/` retains EXIF, GPS, XMP, IPTC, COM, or unsafe APPn metadata markers.
 * - Any `unit.photos[].src` digest mismatches its filename or file content SHA-256.
 * - `MirasaAAA/unit_frame.json` and `web/unit_frame.json` disagree on `site.id`.
 * - Any scene pack has an unknown name, or one of the two GPU variants is there without the other.
 * - Any Brotli sidecar is not on the approved list, has no identity file, or decodes to other bytes.
 * - The shell loads a shared engine that `engine_manifest.json` and the export's own engine do not match.
 * - Any optional `poster.jpg`, `og.jpg`, or `video/walkthrough-720p.mp4` fails hygiene checks.
 */

import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { brotliDecompressSync } from "node:zlib";
import { inspectJpegMetadata, inspectMp4File } from "./jpeg-metadata.mjs";

const REQUIRED_GODOT_FILES = [
  "index.html",
  "index.js",
  "index.wasm",
  "index.pck",
  "blueprint.png",
];

// The four files every export built from one Godot template has in common.
export const ENGINE_FILES = [
  "index.audio.position.worklet.js",
  "index.audio.worklet.js",
  "index.js",
  "index.wasm",
];

// A browser loads exactly one scene pack. `index.pck` runs everywhere and is always
// required. The compressed variants come as a pair (web/pack-select.js), or not at all in
// exports from before they existed.
export const PACK_VARIANTS = ["unit.desktop.pck", "unit.mobile.pck"];
export const PACK_FILES = ["index.pck", ...PACK_VARIANTS];

// A listing publishes `<name>.br` for these files and nothing else. The app's manifest
// reader has the same list (app/src/lib/storage/bundle.ts).
export const LISTING_SIDECAR_SOURCES = ["index.html", ...PACK_FILES];

// A delivery export also keeps the engine's own `.br` files beside the player, so they can
// be checked here. They are served from /engine/<id>/ and never belong to a listing.
const SIDECAR_SOURCES = new Set([...LISTING_SIDECAR_SOURCES, ...ENGINE_FILES]);

// The shell shows one gallery photo behind the loading text.
const BACKDROP_RE = /<img id="tour-backdrop"[^>]*\ssrc="(photos\/[0-9a-f]{64}\.jpg)"/;

const SHARED_ENGINE_RE = /\/engine\/([0-9a-f]{64})\/index\b/g;

const SHA256_PHOTO_FILENAME_RE = /^([0-9a-f]{64})\.jpg$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const PHOTO_SRC_RE = /^photos\/([0-9a-f]{64})\.jpg$/;

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function isRegularFile(filePath) {
  if (!existsSync(filePath)) return false;
  const st = lstatSync(filePath);
  return st.isFile() && !st.isSymbolicLink();
}

/**
 * The engine id: SHA-256 of the canonical JSON that maps each engine file to its digest.
 */
export function engineId(digests) {
  const pairs = ENGINE_FILES.map(
    (name) => `${JSON.stringify(name)}:${JSON.stringify(digests[name])}`,
  );
  return sha256Hex(Buffer.from(`{${pairs.join(",")}}`, "utf8"));
}

/** Check the set of scene packs. Return the size of each one that can be loaded. */
function verifyPacks(godotDir, errors) {
  const sizes = {};
  for (const name of readdirSync(godotDir).sort()) {
    if (!name.toLowerCase().endsWith(".pck")) continue;
    const full = path.join(godotDir, name);
    if (!PACK_FILES.includes(name)) {
      errors.push(`Unknown scene pack: godot/${name}`);
    } else if (!isRegularFile(full)) {
      errors.push(`Scene pack is not a regular file: godot/${name}`);
    } else if (lstatSync(full).size <= 0) {
      if (name !== "index.pck") errors.push(`Scene pack is empty: godot/${name}`);
    } else {
      sizes[name] = lstatSync(full).size;
    }
  }
  const variants = PACK_VARIANTS.filter((name) => name in sizes);
  if (variants.length === 1) {
    errors.push(`The GPU scene packs come as a pair, found only godot/${variants[0]}`);
  }
  return sizes;
}

/**
 * What one first visit downloads at most, before transfer encoding: the engine, the page,
 * the plan, the loading backdrop and the largest single scene pack. Never a sum of packs.
 */
export function initialPayload(godotDir) {
  const size = (name) => {
    const full = path.join(godotDir, name);
    return isRegularFile(full) ? lstatSync(full).size : 0;
  };
  const shell = path.join(godotDir, "index.html");
  const backdrop = isRegularFile(shell)
    ? BACKDROP_RE.exec(readFileSync(shell, "utf8"))?.[1]
    : undefined;
  return (
    ["index.html", "blueprint.png", ...ENGINE_FILES, ...(backdrop ? [backdrop] : [])]
      .map(size)
      .reduce((sum, bytes) => sum + bytes, 0) +
    Math.max(...PACK_FILES.map(size))
  );
}

function isListingSidecar(sidecar) {
  return LISTING_SIDECAR_SOURCES.includes(path.basename(sidecar.identity));
}

/**
 * Check every `.br` in godot/ against the identity file beside it, then the shared
 * engine the shell asks for. Exports without either pass untouched.
 */
function verifyDelivery(buildRoot, godotDir, errors) {
  const sidecars = [];
  let work = 0;
  const MiB = 1024 * 1024;
  const digests = {};
  for (const name of [...ENGINE_FILES, "index.html", ...PACK_FILES]) {
    const full = path.join(godotDir, name);
    if (!isRegularFile(full)) continue;
    if (lstatSync(full).size > 256 * MiB) {
      errors.push(`Object exceeds staging limit: godot/${name}`);
      return { sidecars, sharedEngineId: null };
    }
    if (ENGINE_FILES.includes(name)) digests[name] = sha256Hex(readFileSync(full));
  }

  for (const name of readdirSync(godotDir).sort()) {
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
    if (!isRegularFile(full)) {
      errors.push(`Brotli sidecar is not a regular file: ${label}`);
      continue;
    }
    if (!isRegularFile(identityPath)) {
      errors.push(`Brotli sidecar has no identity file: ${label}`);
      continue;
    }
    const inputBytes = lstatSync(full).size;
    const outputBytes = lstatSync(identityPath).size;
    if (LISTING_SIDECAR_SOURCES.includes(source)) work += inputBytes + outputBytes;
    if (!inputBytes || inputBytes > 64 * MiB || outputBytes > 128 * MiB || work > 512 * MiB) {
      errors.push(`Brotli sidecar exceeds publication limits: ${label}`);
      continue;
    }
    const encoded = readFileSync(full);
    const identity = readFileSync(identityPath);
    let decoded;
    try {
      // The limit stops a hostile sidecar from expanding past the file it stands for.
      const result = brotliDecompressSync(encoded, {
        maxOutputLength: identity.byteLength + 1,
        info: true,
      });
      if (result.engine.bytesWritten !== encoded.byteLength) throw new Error("trailing bytes");
      decoded = result.buffer;
    } catch (err) {
      errors.push(`Brotli sidecar does not decode to godot/${source}: ${label} (${err.code ?? err.message})`);
      continue;
    }
    if (!decoded.equals(identity)) {
      errors.push(`Brotli sidecar does not match godot/${source}: ${label}`);
      continue;
    }
    sidecars.push({
      path: label,
      identity: `godot/${source}`,
      bytes: encoded.byteLength,
      sha256: sha256Hex(encoded),
      identity_bytes: identity.byteLength,
    });
  }

  let sharedEngineId = null;
  const shellPath = path.join(godotDir, "index.html");
  const shell = isRegularFile(shellPath) ? readFileSync(shellPath, "utf8") : "";
  const refs = [...shell.matchAll(SHARED_ENGINE_RE)];
  const wanted = new Set(refs.map((match) => match[1]));
  if (refs.length !== (shell.match(/\/engine\//g)?.length ?? 0)) {
    errors.push("Malformed shared engine reference");
  }
  const manifestPath = path.join(buildRoot, "engine_manifest.json");
  if (wanted.size === 0) {
    return { sidecars, sharedEngineId };
  }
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
    errors.push(
      "The shell's shared engine is not the engine this export was built with",
    );
  }
  const configs = [...shell.matchAll(/^const GODOT_CONFIG = (\{.*\});$/gm)];
  let config;
  try {
    if (configs.length === 1) config = JSON.parse(configs[0][1]);
  } catch {
    // Refused below.
  }
  if (config?.executable !== `/engine/${sharedEngineId}/index` ||
      shell.split(`<script src="/engine/${sharedEngineId}/index.js"></script>`).length !== 2) {
    errors.push("Invalid shared engine script or executable");
  }
  if (!PACK_FILES.includes(config?.mainPack) || !isRegularFile(path.join(godotDir, config.mainPack))) {
    errors.push(
      "A shared-engine shell must name its own scene pack (mainPack index.pck)",
    );
  }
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
    JSON.stringify(Object.keys(manifest.files ?? {}).sort()) !==
      JSON.stringify(ENGINE_FILES)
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
      entry.bytes !== lstatSync(path.join(godotDir, name)).size ||
      !sidecar ||
      entry.br?.sha256 !== sidecar.sha256 ||
      entry.br.bytes !== sidecar.bytes
    ) {
      errors.push(`engine_manifest.json does not match godot/${name}`);
      continue;
    }
    for (const [file, info] of [[name, entry], [`${name}.br`, entry.br]]) {
      const copy = path.join(shared, file);
      if (!isRegularFile(copy) || lstatSync(copy).size !== info.bytes || sha256Hex(readFileSync(copy)) !== info.sha256) {
        errors.push(`Shared engine copy differs from godot/${file}`);
      }
    }
  }
  return { sidecars, sharedEngineId, templateSha256: manifest.template_sha256 };
}

/**
 * Resolve either a build root (containing `godot/`) OR a direct `godot/` export directory.
 */
export function resolveExportDirectories(inputDir) {
  const absInput = path.resolve(inputDir);
  if (!existsSync(absInput)) {
    throw new Error(`Export directory does not exist: ${absInput}`);
  }

  const directGodotMarker =
    existsSync(path.join(absInput, "index.html")) ||
    existsSync(path.join(absInput, "index.wasm")) ||
    path.basename(absInput) === "godot";

  if (directGodotMarker && !existsSync(path.join(absInput, "godot"))) {
    return {
      buildRoot: path.dirname(absInput),
      godotDir: absInput,
      isDirectGodotDir: true,
    };
  }

  return {
    buildRoot: absInput,
    godotDir: path.join(absInput, "godot"),
    isDirectGodotDir: false,
  };
}

export function verifyExport(buildDir) {
  const errors = [];
  const warnings = [];
  const missingFiles = [];
  const digestMismatches = [];
  const metadataViolations = [];

  let dirs;
  try {
    dirs = resolveExportDirectories(buildDir);
  } catch (err) {
    return {
      ok: false,
      errors: [err instanceof Error ? err.message : String(err)],
      warnings,
      summary: {
        buildRoot: path.resolve(buildDir),
        godotDir: null,
        siteId: null,
        photoCount: 0,
        initialBytes: 0,
        missingFiles: [],
        digestMismatches: [],
        metadataViolations: [],
      },
    };
  }

  const { buildRoot, godotDir } = dirs;

  if (!existsSync(godotDir)) {
    errors.push(`Missing godot/ export directory at ${godotDir}`);
    return {
      ok: false,
      errors,
      warnings,
      summary: {
        buildRoot,
        godotDir,
        siteId: null,
        photoCount: 0,
        initialBytes: 0,
        missingFiles: ["godot/"],
        digestMismatches,
        metadataViolations,
      },
    };
  }

  // 1. Check required Godot export files
  for (const rel of REQUIRED_GODOT_FILES) {
    const full = path.join(godotDir, rel);
    if (!isRegularFile(full)) {
      missingFiles.push(`godot/${rel}`);
      errors.push(`Missing required export file: godot/${rel}`);
    } else {
      const st = lstatSync(full);
      if (st.size <= 0) {
        errors.push(`Required export file is empty: godot/${rel}`);
      }
    }
  }

  const packs = verifyPacks(godotDir, errors);
  const { sidecars, sharedEngineId, templateSha256 } = verifyDelivery(
    buildRoot,
    godotDir,
    errors,
  );
  const initialBytes = errors.length ? 0 : initialPayload(godotDir);

  // 2. Load unit_frame.json if present in MirasaAAA/ and/or web/
  const nativeFramePath = path.join(buildRoot, "MirasaAAA", "unit_frame.json");
  const webFramePath = path.join(buildRoot, "web", "unit_frame.json");

  let nativeFrame = null;
  let webFrame = null;

  if (isRegularFile(nativeFramePath)) {
    try {
      nativeFrame = JSON.parse(readFileSync(nativeFramePath, "utf8"));
    } catch (err) {
      errors.push(`Failed to parse MirasaAAA/unit_frame.json: ${err.message}`);
    }
  }
  if (isRegularFile(webFramePath)) {
    try {
      webFrame = JSON.parse(readFileSync(webFramePath, "utf8"));
    } catch (err) {
      errors.push(`Failed to parse web/unit_frame.json: ${err.message}`);
    }
  }

  if (
    nativeFrame &&
    webFrame &&
    nativeFrame?.site?.id !== webFrame?.site?.id
  ) {
    errors.push(
      `site.id mismatch between MirasaAAA/unit_frame.json (${nativeFrame?.site?.id}) and web/unit_frame.json (${webFrame?.site?.id})`,
    );
  }

  const unitFrame = nativeFrame ?? webFrame;
  const siteId = unitFrame?.site?.id ?? null;

  // 3. Verify every entry in unit.photos[] against godot/photos/<sha256>.jpg
  const verifiedPhotoFiles = new Set();
  if (unitFrame && Array.isArray(unitFrame.photos)) {
    const validViews = new Set(
      Array.isArray(unitFrame.views)
        ? unitFrame.views.map((v) => (Array.isArray(v) ? v[0] : v?.id))
        : [],
    );

    for (const photo of unitFrame.photos) {
      const src = typeof photo?.src === "string" ? photo.src : "";
      const match = PHOTO_SRC_RE.exec(src);
      if (!match) {
        digestMismatches.push({
          src,
          reason: "unit.photos[].src must match photos/<64-hex>.jpg",
        });
        errors.push(`Invalid unit.photos[].src format: ${src}`);
        continue;
      }

      const expectedSha = match[1];
      const photoPath = path.join(godotDir, src);
      const resolvedPhotosDir = path.resolve(path.join(godotDir, "photos"));

      if (
        !photoPath.startsWith(resolvedPhotosDir + path.sep) ||
        !isRegularFile(photoPath)
      ) {
        missingFiles.push(`godot/${src}`);
        errors.push(`Referenced gallery photo missing: godot/${src}`);
        continue;
      }

      const buf = readFileSync(photoPath);
      const actualSha = sha256Hex(buf);
      if (actualSha !== expectedSha) {
        digestMismatches.push({
          src,
          expected: expectedSha,
          actual: actualSha,
        });
        errors.push(
          `Photo digest mismatch for godot/${src}: expected ${expectedSha}, got ${actualSha}`,
        );
      }

      if (photo.view && validViews.size > 0 && !validViews.has(photo.view)) {
        errors.push(
          `Photo ${src} references unknown view '${photo.view}' not in unit.views`,
        );
      }

      verifiedPhotoFiles.add(`${expectedSha}.jpg`);
    }
  }

  // 4. Inspect EVERY file under godot/photos/ for digest integrity & ZERO EXIF/GPS/XMP
  const photosDir = path.join(godotDir, "photos");
  let photoCount = 0;

  if (existsSync(photosDir)) {
    const photoEntries = readdirSync(photosDir).sort();
    for (const entry of photoEntries) {
      if (entry.startsWith(".")) continue;
      const fullPath = path.join(photosDir, entry);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        errors.push(`Disallowed symlink or non-file in godot/photos/: ${entry}`);
        continue;
      }

      photoCount += 1;
      if (!verifiedPhotoFiles.has(entry)) {
        errors.push(`Gallery photo is absent from the frame: ${entry}`);
      }
      const buf = readFileSync(fullPath);
      const actualSha = sha256Hex(buf);
      const nameMatch = SHA256_PHOTO_FILENAME_RE.exec(entry);

      if (!nameMatch) {
        digestMismatches.push({
          file: `godot/photos/${entry}`,
          reason: "Filename must be <64-hex-sha256>.jpg",
        });
        errors.push(
          `Gallery photo filename is not a SHA-256 JPEG digest: godot/photos/${entry}`,
        );
      } else if (nameMatch[1] !== actualSha) {
        digestMismatches.push({
          file: `godot/photos/${entry}`,
          expected: nameMatch[1],
          actual: actualSha,
        });
        errors.push(
          `Gallery photo SHA-256 mismatch for godot/photos/${entry}: actual ${actualSha}`,
        );
      }

      const inspection = inspectJpegMetadata(buf);
      if (!inspection.validJpeg) {
        metadataViolations.push({
          file: `godot/photos/${entry}`,
          findings: inspection.findings,
        });
        errors.push(
          `Invalid JPEG in godot/photos/${entry}: ${inspection.findings.join("; ")}`,
        );
      } else if (inspection.hasForbiddenMetadata) {
        metadataViolations.push({
          file: `godot/photos/${entry}`,
          findings: inspection.findings,
        });
        errors.push(
          `Metadata violation in godot/photos/${entry}: ${inspection.findings.join("; ")}`,
        );
      }
    }
  } else {
    warnings.push("No godot/photos/ directory found");
  }

  // 5. Inspect optional poster.jpg, og.jpg, and video/walkthrough-720p.mp4 in buildRoot
  const posterPath = path.join(buildRoot, "poster.jpg");
  if (isRegularFile(posterPath)) {
    const posterCheck = inspectJpegMetadata(readFileSync(posterPath));
    if (!posterCheck.validJpeg || posterCheck.hasForbiddenMetadata) {
      metadataViolations.push({
        file: "poster.jpg",
        findings: posterCheck.findings,
      });
      errors.push(
        `Metadata/format violation in poster.jpg: ${posterCheck.findings.join("; ")}`,
      );
    }
  }

  const ogPath = path.join(buildRoot, "og.jpg");
  if (isRegularFile(ogPath)) {
    const ogCheck = inspectJpegMetadata(readFileSync(ogPath));
    if (!ogCheck.validJpeg || ogCheck.hasForbiddenMetadata) {
      metadataViolations.push({
        file: "og.jpg",
        findings: ogCheck.findings,
      });
      errors.push(
        `Metadata/format violation in og.jpg: ${ogCheck.findings.join("; ")}`,
      );
    }
    if (ogCheck.width !== 1200 || ogCheck.height !== 630) {
      errors.push(
        `og.jpg must be 1200x630, got ${ogCheck.width}x${ogCheck.height}`,
      );
    }
  }

  const videoPath = path.join(buildRoot, "video", "walkthrough-720p.mp4");
  if (isRegularFile(videoPath)) {
    const videoCheck = inspectMp4File(videoPath, { useFfprobe: true });
    if (
      !videoCheck.validMp4 ||
      !videoCheck.fastStart ||
      !videoCheck.audioStripped ||
      videoCheck.findings.length > 0
    ) {
      errors.push(
        `Video verification failed (video/walkthrough-720p.mp4): ${videoCheck.findings.join("; ")}`,
      );
    }
  }

  return {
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
      sidecars: sidecars.filter((s) => isListingSidecar(s)),
      engineSidecars: sidecars.filter((s) => !isListingSidecar(s)),
      sharedEngineId,
      templateSha256,
      missingFiles,
      digestMismatches,
      metadataViolations,
    },
  };
}
