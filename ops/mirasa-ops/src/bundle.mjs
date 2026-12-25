/**
 * Builds canonical `bundle.json` conforming strictly to
 * `contracts/mirasa.tour-bundle-1.schema.json` (excluding `bundle.json` from `files[]`).
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { inspectJpegMetadata, inspectMp4File } from "./jpeg-metadata.mjs";
import { initialPayload, resolveExportDirectories, verifyExport } from "./verify-export.mjs";

const APPROVED_GODOT_ROOT_EXTS = new Set([
  ".html",
  ".js",
  ".wasm",
  ".pck",
  ".png",
  ".ico",
  ".svg",
]);

export function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

export function canonicalizeJson(value) {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalizeJson(item)).join(",")}]`;
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return `{${keys
    .map((k) => `${JSON.stringify(k)}:${canonicalizeJson(value[k])}`)
    .join(",")}}`;
}

export function contentTypeForPath(relPath) {
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".wasm")) return "application/wasm";
  if (lower.endsWith(".pck")) return "application/octet-stream";
  if (lower.endsWith(".html")) return "text/html; charset=utf-8";
  if (lower.endsWith(".js") || lower.endsWith(".mjs")) {
    return "application/javascript";
  }
  if (lower.endsWith(".json")) return "application/json; charset=utf-8";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  if (lower.endsWith(".mp4")) return "video/mp4";
  if (lower.endsWith(".ico")) return "image/x-icon";
  // Includes `.br` sidecars: a stored object is raw bytes, and only the server that
  // picks one for a request may add the original type and Content-Encoding.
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
  if (!existsSync(p)) return false;
  const st = lstatSync(p);
  return st.isFile() && !st.isSymbolicLink();
}

function defaultLabelFromId(id) {
  const clean = String(id)
    .replace(/_/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
  return { vi: clean, en: clean };
}

/**
 * Validate `buildDir` and build a canonical `mirasa.tour-bundle/1` manifest.
 * Fails closed if `verifyExport` reports any error or required poster/og assets are missing.
 *
 * `listingKey` is required: a bundle never borrows the identity of another listing.
 * `includeSidecars` (default: on for a shared-engine export, off otherwise) also lists the
 * verified `.br` siblings of the page and the scene packs. The engine's own sidecars stay
 * out, because they are served from /engine/<id>/. `initial_bytes` always counts identity
 * files only, with the largest single scene pack.
 */
export function buildTourBundle(buildDir, options = {}) {
  const verification = verifyExport(buildDir);
  if (!verification.ok) {
    const err = new Error(
      `Export verification failed:\n- ${verification.errors.join("\n- ")}`,
    );
    err.verification = verification;
    throw err;
  }

  const { sidecars, sharedEngineId, templateSha256 } = verification.summary;
  const includeSidecars = options.includeSidecars ?? Boolean(sharedEngineId);

  const { buildRoot, godotDir } = resolveExportDirectories(buildDir);

  const nativeFramePath = path.join(buildRoot, "MirasaAAA", "unit_frame.json");
  const webFramePath = path.join(buildRoot, "web", "unit_frame.json");
  const framePath = isRegularFile(nativeFramePath)
    ? nativeFramePath
    : isRegularFile(webFramePath)
      ? webFramePath
      : null;

  const unitFrame = framePath
    ? JSON.parse(readFileSync(framePath, "utf8"))
    : null;

  // Only the original pilot has a legacy site key containing a private unit
  // number. Keep it in the operator manifest, never in the public frame.
  const publicId = unitFrame?.site?.id;
  const siteId = options.pilot && publicId === options.pilot.publicId ? options.pilot.databaseId : publicId;
  if (options.siteId && siteId !== options.siteId && publicId !== options.siteId) {
    throw new Error("Export site.id does not match requested site");
  }
  if (!siteId || !/^[a-z0-9][a-z0-9-]{2,80}$/.test(siteId)) {
    throw new Error(
      `Missing or invalid site_id (expected ^[a-z0-9][a-z0-9-]{2,80}$): ${siteId}`,
    );
  }

  const { listingKey } = options;
  if (typeof listingKey !== "string" || !listingKey) {
    throw new Error("Missing listingKey: every bundle names its own listing");
  }
  const engineVersion = options.engineVersion ?? "4.7.2";
  const sourceCommit = options.sourceCommit ?? detectGitCommit();
  const createdAt = options.createdAt ?? new Date().toISOString();

  // Collect views from unit_frame.json or fallback
  const rawViews = Array.isArray(unitFrame?.views) ? unitFrame.views : [];
  const views =
    rawViews.length > 0
      ? rawViews.map((v, index) => {
          const id = Array.isArray(v) ? String(v[0]) : String(v.id);
          const label =
            (Array.isArray(v) ? unitFrame.view_labels?.[id] : v.label) ?? {};
          return {
            id,
            index,
            label:
              label.vi && label.en
                ? { vi: String(label.vi), en: String(label.en) }
                : defaultLabelFromId(id),
          };
        })
      : [{ id: "living", index: 0, label: { vi: "Phòng khách", en: "Living room" } }];

  const files = [];
  const filePathsMap = new Map();
  // One visitor loads one scene pack, so this counts the largest and never the sum.
  const initialBytes = initialPayload(godotDir);

  // 1. Approved files directly inside godot/
  for (const name of readdirSync(godotDir).sort()) {
    if (name.startsWith(".")) continue;
    const full = path.join(godotDir, name);
    if (!isRegularFile(full)) continue;
    const ext = path.extname(name).toLowerCase();
    if (!APPROVED_GODOT_ROOT_EXTS.has(ext)) continue;

    const buf = readFileSync(full);
    const relPath = `godot/${name}`;
    files.push({
      path: relPath,
      bytes: buf.byteLength,
      sha256: sha256Hex(buf),
      content_type: contentTypeForPath(relPath),
    });
    filePathsMap.set(relPath, full);
  }

  // 1b. Brotli siblings, exactly as verified above
  for (const sidecar of includeSidecars ? sidecars : []) {
    const full = path.join(godotDir, path.basename(sidecar.path));
    const buf = readFileSync(full);
    if (sha256Hex(buf) !== sidecar.sha256) {
      throw new Error(`${sidecar.path} changed after verification`);
    }
    files.push({
      path: sidecar.path,
      bytes: sidecar.bytes,
      sha256: sidecar.sha256,
      content_type: contentTypeForPath(sidecar.path),
    });
    filePathsMap.set(sidecar.path, full);
  }

  // 2. Sanitized gallery photos under godot/photos/
  const unitPhotosBySrc = new Map();
  if (Array.isArray(unitFrame?.photos)) {
    unitFrame.photos.forEach((p, idx) => {
      if (p?.src) {
        unitPhotosBySrc.set(p.src, { ...p, order: idx + 1 });
      }
    });
  }

  const photos = [];
  const photosDir = path.join(godotDir, "photos");
  if (existsSync(photosDir)) {
    const entries = readdirSync(photosDir).sort();
    let fallbackOrder = 0;
    for (const name of entries) {
      if (name.startsWith(".")) continue;
      const full = path.join(photosDir, name);
      if (!isRegularFile(full)) continue;
      const buf = readFileSync(full);
      const digest = sha256Hex(buf);
      const meta = inspectJpegMetadata(buf);
      const relPath = `godot/photos/${name}`;
      const unitMeta = unitPhotosBySrc.get(`photos/${name}`);
      if (!unitMeta) throw new Error(`Unlisted gallery file: ${name}`);
      fallbackOrder += 1;

      files.push({
        path: relPath,
        bytes: buf.byteLength,
        sha256: digest,
        content_type: "image/jpeg",
      });
      filePathsMap.set(relPath, full);

      const enLabel = unitMeta?.label || `Photo ${fallbackOrder}`;
      const viLabel = unitMeta?.label_vi || enLabel;

      photos.push({
        id: digest,
        order: unitMeta?.order ?? fallbackOrder,
        path: relPath,
        sha256: digest,
        bytes: buf.byteLength,
        width: meta.width,
        height: meta.height,
        label: { vi: viLabel, en: enLabel },
        view_id: unitMeta?.view ?? null,
        sanitized: true,
        exif_stripped: true,
      });
    }
    photos.sort((a, b) => a.order - b.order);
  }

  // 3. Required poster.jpg and og.jpg
  const posterFull = path.join(buildRoot, "poster.jpg");
  if (!isRegularFile(posterFull)) {
    throw new Error(`Missing required poster.jpg at ${posterFull}`);
  }
  const posterBuf = readFileSync(posterFull);
  const posterMeta = inspectJpegMetadata(posterBuf);
  if (!posterMeta.validJpeg || posterMeta.hasForbiddenMetadata) {
    throw new Error(`poster.jpg failed metadata inspection`);
  }
  const posterSha = sha256Hex(posterBuf);
  const poster = {
    path: "poster.jpg",
    sha256: posterSha,
    bytes: posterBuf.byteLength,
    width: posterMeta.width,
    height: posterMeta.height,
  };
  files.push({
    path: "poster.jpg",
    bytes: posterBuf.byteLength,
    sha256: posterSha,
    content_type: "image/jpeg",
  });
  filePathsMap.set("poster.jpg", posterFull);

  // Optional tour-still.jpg: a picture taken inside the tour (foundation/tools/still.py)
  let still = null;
  const stillFull = path.join(buildRoot, "tour-still.jpg");
  if (isRegularFile(stillFull)) {
    const buf = readFileSync(stillFull);
    const meta = inspectJpegMetadata(buf);
    if (!meta.validJpeg || meta.hasForbiddenMetadata || meta.width < 960 || meta.height < 540) {
      throw new Error(`tour-still.jpg must be a clean JPEG of at least 960x540 (got ${meta.width}x${meta.height})`);
    }
    const sha256 = sha256Hex(buf);
    still = { path: "tour-still.jpg", sha256, bytes: buf.byteLength, width: meta.width, height: meta.height };
    files.push({ path: "tour-still.jpg", bytes: buf.byteLength, sha256, content_type: "image/jpeg" });
    filePathsMap.set("tour-still.jpg", stillFull);
  }

  const ogFull = path.join(buildRoot, "og.jpg");
  if (!isRegularFile(ogFull)) {
    throw new Error(`Missing required og.jpg (1200x630) at ${ogFull}`);
  }
  const ogBuf = readFileSync(ogFull);
  const ogMeta = inspectJpegMetadata(ogBuf);
  if (
    !ogMeta.validJpeg ||
    ogMeta.hasForbiddenMetadata ||
    ogMeta.width !== 1200 ||
    ogMeta.height !== 630
  ) {
    throw new Error(
      `og.jpg must be a clean 1200x630 JPEG (got ${ogMeta.width}x${ogMeta.height})`,
    );
  }
  const ogSha = sha256Hex(ogBuf);
  if (still && (still.sha256 === ogSha || files.some((f) => f.path !== still.path && f.sha256 === still.sha256))) {
    throw new Error("tour-still.jpg is a copy of a real photo");
  }
  const og_image = {
    path: "og.jpg",
    sha256: ogSha,
    bytes: ogBuf.byteLength,
    width: 1200,
    height: 630,
  };
  files.push({
    path: "og.jpg",
    bytes: ogBuf.byteLength,
    sha256: ogSha,
    content_type: "image/jpeg",
  });
  filePathsMap.set("og.jpg", ogFull);

  // 4. Optional sanitized walkthrough video
  let video = null;
  const videoFull = path.join(buildRoot, "video", "walkthrough-720p.mp4");
  if (isRegularFile(videoFull)) {
    const videoCheck = inspectMp4File(videoFull, { useFfprobe: true });
    const videoBuf = readFileSync(videoFull);
    const videoSha = sha256Hex(videoBuf);
    video = {
      path: "video/walkthrough-720p.mp4",
      sha256: videoSha,
      bytes: videoBuf.byteLength,
      width: videoCheck.width ?? 1280,
      height: videoCheck.height ?? 720,
      duration_sec: videoCheck.durationSec ?? 1,
      codec: "h264",
      audio_stripped: true,
      fast_start: true,
    };
    files.push({
      path: "video/walkthrough-720p.mp4",
      bytes: videoBuf.byteLength,
      sha256: videoSha,
      content_type: "video/mp4",
    });
    filePathsMap.set("video/walkthrough-720p.mp4", videoFull);
  }

  // Sort files deterministically and ensure bundle.json is NEVER included in files[]
  files.sort((a, b) => a.path.localeCompare(b.path));
  if (files.some((f) => f.path === "bundle.json")) {
    throw new Error("bundle.json must never appear in files[]");
  }

  const planStatus = options.planStatus ?? "estimated";
  const plan =
    planStatus === "verified"
      ? {
          status: "verified",
          source: {
            title:
              options.planTitle ?? "Published developer floor plan sheet",
            checked_at:
              options.planCheckedAt ?? new Date().toISOString().slice(0, 10),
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
      version: engineVersion,
      ...(templateSha256 ? { template_sha256: templateSha256 } : {}),
    },
    bridge_protocol: "mirasa.tour/1",
    source_commit: sourceCommit,
    created_at: createdAt,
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
  const bundleSha256 = sha256Hex(Buffer.from(canonical, "utf8"));

  return {
    manifest,
    canonicalManifestJson: canonical,
    bundleSha256,
    buildRoot,
    godotDir,
    filePathsMap,
    verification,
  };
}
