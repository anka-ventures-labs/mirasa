/**
 * `mirasa-ops sanitize <mediaDir> <outDir>` (§7.2):
 * - Normal-orientation JPEGs: lossless binary metadata strip (keeps safe ICC profile, strips all EXIF/GPS/XMP/IPTC/COM).
 * - EXIF-rotated JPEGs & non-JPEG images (PNG/WebP/HEIC/AVIF): transpose orientation cleanly via Pillow (or ffmpeg fallback)
 *   and emit clean JPEG with zero EXIF/GPS/XMP.
 * - Videos (.mov/.mp4/.m4v/.webm): silent 720p H.264 `+faststart` MP4 with audio, subtitles, chapters, and metadata stripped.
 */

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import {
  inspectJpegMetadata,
  inspectMp4File,
  stripJpegMetadataLossless,
} from "./jpeg-metadata.mjs";

const PHOTO_EXTS = new Set([".jpg", ".jpeg", ".png", ".webp", ".heic", ".avif"]);
const VIDEO_EXTS = new Set([".mov", ".mp4", ".m4v", ".webm"]);

function checkDestination(src, dest) {
  const existing = lstatSync(dest, { throwIfNoEntry: false });
  if (!existing) return;
  if (!existing.isFile() || existing.nlink > 1 || realpathSync(src) === realpathSync(dest)) {
    throw new Error("Sanitization requires a separate output file without links");
  }
}

function sha256Hex(buf) {
  return createHash("sha256").update(buf).digest("hex");
}

function reencodeCleanJpegWithPillow(srcPath, destPath) {
  const pyScript = `
import sys
from PIL import Image, ImageOps

src, dst = sys.argv[1], sys.argv[2]
with Image.open(src) as img:
    icc = img.info.get("icc_profile")
    transposed = ImageOps.exif_transpose(img)
    if transposed.mode != "RGB":
        transposed = transposed.convert("RGB")
    save_kwargs = {"format": "JPEG", "quality": 92, "optimize": True}
    if icc:
        save_kwargs["icc_profile"] = icc
    transposed.save(dst, **save_kwargs)
`;
  execFileSync("python3", ["-c", pyScript, srcPath, destPath], {
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 60_000,
  });
}

function reencodeCleanJpegWithFfmpeg(srcPath, destPath) {
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-i",
      srcPath,
      "-map_metadata",
      "-1",
      "-frames:v",
      "1",
      "-q:v",
      "2",
      destPath,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
    },
  );
}

/**
 * Sanitize a single photo file into a clean JPEG at `destPath`.
 * Re-verifies with `inspectJpegMetadata` after writing and fails closed if any metadata survives.
 */
export function sanitizePhotoFile(srcPath, destPath) {
  checkDestination(srcPath, destPath);
  const ext = path.extname(srcPath).toLowerCase();
  const isJpeg = ext === ".jpg" || ext === ".jpeg";

  if (isJpeg) {
    const whole = readFileSync(srcPath);
    const inspected = inspectJpegMetadata(whole);
    if (!inspected.validJpeg && inspected.end === null) {
      throw new Error(`Invalid JPEG source file: ${srcPath}`);
    }
    // Drop whatever a phone appended after the picture (Samsung writes capture data there).
    const raw = whole.subarray(0, inspected.end);

    const needsRotation =
      inspected.orientation !== null && inspected.orientation !== 1;

    if (!needsRotation) {
      const stripped = stripJpegMetadataLossless(raw);
      writeFileSync(destPath, stripped);
    } else {
      try {
        reencodeCleanJpegWithPillow(srcPath, destPath);
      } catch {
        reencodeCleanJpegWithFfmpeg(srcPath, destPath);
      }
      // Run binary stripper on re-encoded output as defense-in-depth
      const reencoded = readFileSync(destPath);
      const cleaned = stripJpegMetadataLossless(reencoded);
      writeFileSync(destPath, cleaned);
    }
  } else {
    try {
      reencodeCleanJpegWithPillow(srcPath, destPath);
    } catch {
      reencodeCleanJpegWithFfmpeg(srcPath, destPath);
    }
    const reencoded = readFileSync(destPath);
    const cleaned = stripJpegMetadataLossless(reencoded);
    writeFileSync(destPath, cleaned);
  }

  // Fail closed: independently re-verify zero EXIF/GPS/XMP/IPTC/COM survived
  const finalBuf = readFileSync(destPath);
  const check = inspectJpegMetadata(finalBuf);
  if (!check.validJpeg || check.hasForbiddenMetadata) {
    throw new Error(
      `Sanitized photo failed verification (${destPath}): ${check.findings.join("; ")}`,
    );
  }

  return {
    outputPath: destPath,
    sha256: sha256Hex(finalBuf),
    bytes: finalBuf.byteLength,
    width: check.width,
    height: check.height,
    exifStripped: true,
    hasIccProfile: check.hasIccProfile,
  };
}

/**
 * Transcode a walkthrough video into a silent 720p H.264 `+faststart` MP4
 * with all audio, subtitles, chapters, and location/camera metadata removed.
 */
export function sanitizeVideoFile(srcPath, destPath) {
  checkDestination(srcPath, destPath);
  execFileSync(
    "ffmpeg",
    [
      "-y",
      "-i",
      srcPath,
      "-map",
      "0:v:0",
      "-an",
      "-sn",
      "-dn",
      "-map_metadata",
      "-1",
      "-map_chapters",
      "-1",
      "-vf",
      "scale='min(1280,iw)':'min(720,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "23",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "+faststart",
      "-fflags",
      "+bitexact",
      "-flags:v",
      "+bitexact",
      destPath,
    ],
    {
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 300_000,
    },
  );

  const check = inspectMp4File(destPath, { useFfprobe: true });
  if (!check.validMp4 || !check.fastStart || !check.audioStripped || check.findings.length > 0) {
    throw new Error(
      `Sanitized video failed verification (${destPath}): ${check.findings.join("; ")}`,
    );
  }

  const buf = readFileSync(destPath);
  return {
    outputPath: destPath,
    sha256: sha256Hex(buf),
    bytes: buf.byteLength,
    width: check.width,
    height: check.height,
    durationSec: check.durationSec,
    codec: check.codec || "h264",
    audioStripped: true,
    fastStart: true,
  };
}

/**
 * Sanitize all photos and walkthrough videos from `mediaDir` into `outDir`.
 */
export function sanitizeMediaDirectory(mediaDir, outDir) {
  const absMedia = path.resolve(mediaDir);
  const absOut = path.resolve(outDir);
  mkdirSync(absOut, { recursive: true });
  if (realpathSync(absOut) === realpathSync(absMedia)) {
    throw new Error("Sanitization requires a separate output directory");
  }

  const entries = readdirSync(absMedia).sort();
  const photos = [];
  const videos = [];

  let videoCount = 0;

  for (const name of entries) {
    if (name.startsWith(".")) continue;
    const fullPath = path.join(absMedia, name);
    const st = lstatSync(fullPath);
    if (st.isSymbolicLink() || !st.isFile()) continue;

    const ext = path.extname(name).toLowerCase();
    const stem = path.basename(name, ext);

    if (PHOTO_EXTS.has(ext)) {
      const outName = `${stem}.jpg`;
      const destPath = path.join(absOut, outName);
      const result = sanitizePhotoFile(fullPath, destPath);
      photos.push({ source: name, output: outName, ...result });
    } else if (VIDEO_EXTS.has(ext)) {
      videoCount += 1;
      const videoDir = path.join(absOut, "video");
      mkdirSync(videoDir, { recursive: true });
      const outName =
        videoCount === 1
          ? "walkthrough-720p.mp4"
          : `walkthrough-${videoCount}-720p.mp4`;
      const destPath = path.join(videoDir, outName);
      const result = sanitizeVideoFile(fullPath, destPath);
      videos.push({ source: name, output: `video/${outName}`, ...result });
    }
  }

  return {
    mediaDir: absMedia,
    outDir: absOut,
    photos,
    videos,
  };
}
