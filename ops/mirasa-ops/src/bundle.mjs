/**
 * Builds canonical `bundle.json` conforming strictly to
 * `contracts/mirasa.tour-bundle-1.schema.json` (excluding `bundle.json` from `files[]`).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { inspectJpegMetadata, inspectMp4File } from "./jpeg-metadata.mjs";
import {
  getVerifiedFileCache,
  initialPayload,
  resolveExportDirectories,
  verifyExport,
  verifyExportAsync,
} from "./verify-export.mjs";

const APPROVED_GODOT_ROOT_EXTS = new Set([".html", ".js", ".wasm", ".pck", ".png", ".ico", ".svg"]);

export const sha256Hex = (buf) => createHash("sha256").update(buf).digest("hex");

export function canonicalizeJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalizeJson).join(",")}]`;
  const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`).join(",")}}`;
}

export function contentTypeForPath(relPath) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".pck")) return "application/octet-stream";
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "application/javascript";
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".ico")) return "image/x-icon";
  return "application/octet-stream";
}

function detectGitCommit() {
  try {
    const out = execFileSync("git", ["rev-parse", "--short=12", "HEAD"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    if (/^[0-9a-f]{7,40}$/.test(out)) return out;
  } catch {
    // Ignore when run outside git repo
  }
  return "0000000";
}

function isRegularFile(p) {
  try {
    const st = lstatSync(p);
    return st.isFile() && !st.isSymbolicLink();
  } catch {
    return false;
  }
}

function defaultLabelFromId(id) {
  const clean = String(id).replace(/_/g, " ").replace(/\b\w/g, (ch) => ch.toUpperCase());
  return { vi: clean, en: clean };
}

function readCachedFile(cache, fullPath, jpeg = false) {
  const cached = cache?.files.get(fullPath);
  if (cached && (!jpeg || cached.jpeg)) return cached;
  const buf = readFileSync(fullPath);
  const entry = { bytes: buf.byteLength, sha256: sha256Hex(buf), ...(jpeg ? { jpeg: inspectJpegMetadata(buf) } : {}) };
  cache?.files.set(fullPath, entry);
  return entry;
}

function assembleTourBundle(buildDir, verification, options = {}) {
  if (!verification.ok) {
    const err = new Error(`Export verification failed:\n- ${verification.errors.join("\n- ")}`);
    err.verification = verification;
    throw err;
  }

  const cache = getVerifiedFileCache(verification);
  const { sidecars, sharedEngineId, templateSha256 } = verification.summary;
  const includeSidecars = options.includeSidecars ?? Boolean(sharedEngineId);
  const { buildRoot, godotDir } = resolveExportDirectories(buildDir);

  let unitFrame = cache?.unitFrame ?? null;
  if (!unitFrame) {
    const framePath = ["MirasaAAA", "web"]
      .map((dir) => path.join(buildRoot, dir, "unit_frame.json"))
      .find(isRegularFile);
    unitFrame = framePath ? JSON.parse(readFileSync(framePath, "utf8")) : null;
  }

  const publicId = unitFrame?.site?.id;
  const siteId = options.pilot && publicId === options.pilot.publicId ? options.pilot.databaseId : publicId;
  if (options.siteId && siteId !== options.siteId && publicId !== options.siteId) {
    throw new Error("Export site.id does not match requested site");
  }
  if (!siteId || !/^[a-z0-9][a-z0-9-]{2,80}$/.test(siteId)) {
    throw new Error(`Missing or invalid site_id (expected ^[a-z0-9][a-z0-9-]{2,80}$): ${siteId}`);
  }

  const { listingKey } = options;
  if (typeof listingKey !== "string" || !listingKey) {
    throw new Error("Missing listingKey: every bundle names its own listing");
  }

  const rawViews = Array.isArray(unitFrame?.views) ? unitFrame.views : [];
  const views =
    rawViews.length > 0
      ? rawViews.map((v, index) => {
          const id = Array.isArray(v) ? String(v[0]) : String(v.id);
          const label = (Array.isArray(v) ? unitFrame.view_labels?.[id] : v.label) ?? {};
          return {
            id,
            index,
            label: label.vi && label.en ? { vi: String(label.vi), en: String(label.en) } : defaultLabelFromId(id),
          };
        })
      : [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living room" } }];

  const files = [];
  const filePathsMap = new Map();
  const addFile = (relPath, full, info, contentType = contentTypeForPath(relPath)) => {
    files.push({ path: relPath, bytes: info.bytes, sha256: info.sha256, content_type: contentType });
    filePathsMap.set(relPath, full);
  };
  const initialBytes =
    verification.summary.initialBytes > 0
      ? verification.summary.initialBytes
      : initialPayload(godotDir, cache?.shell);

  // 1. Approved files directly inside godot/ and verified Brotli siblings
  for (const name of readdirSync(godotDir).sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(godotDir, name);
    if (isRegularFile(full) && APPROVED_GODOT_ROOT_EXTS.has(path.extname(name).toLowerCase())) {
      addFile(`godot/${name}`, full, readCachedFile(cache, full));
    }
  }
  for (const sidecar of includeSidecars ? sidecars : []) {
    const full = path.join(godotDir, path.basename(sidecar.path));
    if (readCachedFile(cache, full).sha256 !== sidecar.sha256) {
      throw new Error(`${sidecar.path} changed after verification`);
    }
    addFile(sidecar.path, full, sidecar);
  }

  // 2. Sanitized gallery photos under godot/photos/
  const unitPhotosBySrc = new Map();
  if (Array.isArray(unitFrame?.photos)) {
    unitFrame.photos.forEach((p, idx) => {
      if (p?.src) unitPhotosBySrc.set(p.src, { ...p, order: idx + 1 });
    });
  }
  const photos = [];
  const photosDir = path.join(godotDir, "photos");
  if (existsSync(photosDir)) {
    let fallbackOrder = 0;
    for (const name of readdirSync(photosDir).sort()) {
      if (name.startsWith(".")) continue;
      const full = path.join(photosDir, name);
      if (!isRegularFile(full)) continue;
      const unitMeta = unitPhotosBySrc.get(`photos/${name}`);
      if (!unitMeta) throw new Error(`Unlisted gallery file: ${name}`);
      const info = readCachedFile(cache, full, true);
      const relPath = `godot/photos/${name}`;
      fallbackOrder += 1;
      addFile(relPath, full, info, "image/jpeg");
      const enLabel = unitMeta.label || `Photo ${fallbackOrder}`;
      photos.push({
        id: info.sha256,
        order: unitMeta.order ?? fallbackOrder,
        path: relPath,
        sha256: info.sha256,
        bytes: info.bytes,
        width: info.jpeg.width,
        height: info.jpeg.height,
        label: { vi: unitMeta.label_vi || enLabel, en: enLabel },
        view_id: unitMeta.view ?? null,
        sanitized: true,
        exif_stripped: true,
      });
    }
    photos.sort((a, b) => a.order - b.order);
  }

  // 3. Required poster.jpg, optional tour-still.jpg, and required og.jpg
  const loadRootJpeg = (relPath, required, validate) => {
    const full = path.join(buildRoot, relPath);
    if (!isRegularFile(full)) {
      if (required) throw new Error(`Missing required ${relPath}${relPath === "og.jpg" ? " (1200x630)" : ""} at ${full}`);
      return null;
    }
    const info = readCachedFile(cache, full, true);
    validate(info.jpeg);
    addFile(relPath, full, info, "image/jpeg");
    return { path: relPath, sha256: info.sha256, bytes: info.bytes, width: info.jpeg.width, height: info.jpeg.height };
  };

  const poster = loadRootJpeg("poster.jpg", true, (m) => {
    if (!m.validJpeg || m.hasForbiddenMetadata) throw new Error("poster.jpg failed metadata inspection");
  });
  const still = loadRootJpeg("tour-still.jpg", false, (m) => {
    if (!m.validJpeg || m.hasForbiddenMetadata || m.width < 960 || m.height < 540) {
      throw new Error(`tour-still.jpg must be a clean JPEG of at least 960x540 (got ${m.width}x${m.height})`);
    }
  });
  const og_image = loadRootJpeg("og.jpg", true, (m) => {
    if (!m.validJpeg || m.hasForbiddenMetadata || m.width !== 1200 || m.height !== 630) {
      throw new Error(`og.jpg must be a clean 1200x630 JPEG (got ${m.width}x${m.height})`);
    }
  });
  if (still && files.some((f) => f.path !== still.path && f.sha256 === still.sha256)) {
    throw new Error("tour-still.jpg is a copy of a real photo");
  }

  // 4. Optional sanitized walkthrough video
  let video = null;
  const videoFull = path.join(buildRoot, "video", "walkthrough-720p.mp4");
  if (isRegularFile(videoFull)) {
    const videoCheck = cache?.mp4 ?? inspectMp4File(videoFull, { useFfprobe: true });
    const videoInfo = readCachedFile(cache, videoFull);
    video = {
      path: "video/walkthrough-720p.mp4",
      sha256: videoInfo.sha256,
      bytes: videoInfo.bytes,
      width: videoCheck.width ?? 1280,
      height: videoCheck.height ?? 720,
      duration_sec: videoCheck.durationSec ?? 1,
      codec: "h264",
      audio_stripped: true,
      fast_start: true,
    };
    addFile("video/walkthrough-720p.mp4", videoFull, videoInfo, "video/mp4");
  }

  files.sort((a, b) => a.path.localeCompare(b.path));
  if (files.some((f) => f.path === "bundle.json")) {
    throw new Error("bundle.json must never appear in files[]");
  }

  const plan =
    (options.planStatus ?? "estimated") === "verified"
      ? {
          status: "verified",
          source: {
            title: options.planTitle ?? "Published developer floor plan sheet",
            checked_at: options.planCheckedAt ?? new Date().toISOString().slice(0, 10),
            ...(options.planSheet ? { sheet: options.planSheet } : {}),
            ...(options.planStack ? { stack: options.planStack } : {}),
            ...(options.planUrl ? { url: options.planUrl } : {}),
          },
        }
      : { status: "estimated", source: null };

  const manifest = {
    schema: "mirasa.tour-bundle/1",
    listing_key: listingKey,
    site_id: siteId,
    ...(options.bundleVersion ? { bundle_version: options.bundleVersion } : {}),
    engine: {
      name: "godot",
      version: options.engineVersion ?? "4.7.2",
      ...(templateSha256 ? { template_sha256: templateSha256 } : {}),
    },
    bridge_protocol: "mirasa.tour/1",
    source_commit: options.sourceCommit ?? detectGitCommit(),
    created_at: options.createdAt ?? new Date().toISOString(),
    initial_bytes: Math.max(1, initialBytes),
    plan,
    views,
    photos,
    poster,
    ...(still ? { still } : {}),
    og_image,
    ...(video ? { video } : {}),
    files,
  };

  const canonical = canonicalizeJson(manifest);
  return {
    manifest,
    canonicalManifestJson: canonical,
    bundleSha256: sha256Hex(Buffer.from(canonical, "utf8")),
    buildRoot,
    godotDir,
    filePathsMap,
    verification,
  };
}

export function buildTourBundle(buildDir, options = {}) {
  return assembleTourBundle(buildDir, options.verification ?? verifyExport(buildDir), options);
}

export async function buildTourBundleAsync(buildDir, options = {}) {
  return assembleTourBundle(buildDir, options.verification ?? (await verifyExportAsync(buildDir)), options);
}
