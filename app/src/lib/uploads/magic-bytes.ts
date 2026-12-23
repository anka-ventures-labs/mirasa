import type { AllowedExtension, MediaKind } from "./constants";

/**
 * Pure-Buffer magic-byte sniffer for the first <= 64 bytes of an uploaded object
 * (§2.5, §6.2 T20). Zero external dependencies, zero full-file buffering.
 */

export type DetectedFormat =
  | "jpeg"
  | "png"
  | "webp"
  | "heic"
  | "avif"
  | "mp4"
  | "mov"
  | "webm"
  | "pdf"
  | "dwg"
  | "dxf";

export interface MagicByteDetection {
  readonly format: DetectedFormat;
  readonly kind: MediaKind;
  readonly mime: string;
  readonly compatibleExtensions: readonly AllowedExtension[];
}

export type MagicByteValidationResult =
  | {
      readonly ok: true;
      readonly detection: MagicByteDetection;
    }
  | {
      readonly ok: false;
      readonly reason:
        | "empty_header"
        | "hostile_signature"
        | "unrecognized_magic_bytes"
        | "kind_mismatch"
        | "extension_mismatch";
      readonly detectedFormat?: DetectedFormat;
      readonly detectedMime?: string;
    };

const HEIC_BRANDS = new Set([
  "heic",
  "heix",
  "hevc",
  "hevx",
  "mif1",
  "msf1",
  "heim",
  "heis",
  "hevm",
  "hevs",
]);

const AVIF_BRANDS = new Set(["avif", "avis"]);

const MOV_BRANDS = new Set(["qt  "]);

const MP4_BRANDS = new Set([
  "isom",
  "iso2",
  "iso3",
  "iso4",
  "iso5",
  "iso6",
  "mp41",
  "mp42",
  "avc1",
  "M4V ",
  "M4VH",
  "M4VP",
  "dash",
  "msdh",
  "msix",
  "f4v ",
  "3gp4",
  "3gp5",
]);

function startsWithBytes(buf: Buffer, sig: readonly number[]): boolean {
  if (buf.length < sig.length) return false;
  for (let i = 0; i < sig.length; i += 1) {
    if (buf[i] !== sig[i]) return false;
  }
  return true;
}

/**
 * Detect obviously hostile or disallowed payloads (executables, scripts, HTML,
 * SVG, XML, ZIP archives) that might be renamed to `.jpg`, `.pdf`, `.dxf`, etc.
 */
function hasHostileSignature(buf: Buffer): boolean {
  // Windows PE / MZ executable
  if (buf.length >= 2 && buf[0] === 0x4d && buf[1] === 0x5a) return true;
  // Linux ELF executable
  if (startsWithBytes(buf, [0x7f, 0x45, 0x4c, 0x46])) return true;
  // Mach-O 32/64/fat binaries
  if (
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xce]) ||
    startsWithBytes(buf, [0xfe, 0xed, 0xfa, 0xcf]) ||
    startsWithBytes(buf, [0xce, 0xfa, 0xed, 0xfe]) ||
    startsWithBytes(buf, [0xcf, 0xfa, 0xed, 0xfe]) ||
    startsWithBytes(buf, [0xca, 0xfe, 0xba, 0xbe])
  ) {
    return true;
  }
  // ZIP / OOXML / JAR
  if (startsWithBytes(buf, [0x50, 0x4b, 0x03, 0x04])) return true;
  // Shebang script (#!)
  if (buf.length >= 2 && buf[0] === 0x23 && buf[1] === 0x21) return true;

  // Textual markup / script payloads (strip optional UTF-8 BOM + whitespace)
  let offset = 0;
  if (
    buf.length >= 3 &&
    buf[0] === 0xef &&
    buf[1] === 0xbb &&
    buf[2] === 0xbf
  ) {
    offset = 3;
  }
  const headText = buf
    .subarray(offset, Math.min(buf.length, 64))
    .toString("latin1")
    .trimStart()
    .toLowerCase();

  if (
    headText.startsWith("<!doctype") ||
    headText.startsWith("<html") ||
    headText.startsWith("<svg") ||
    headText.startsWith("<script") ||
    headText.startsWith("<?xml") ||
    headText.startsWith("<?php") ||
    headText.startsWith("<head") ||
    headText.startsWith("<body")
  ) {
    return true;
  }

  return false;
}

/**
 * Inspect an ISO Base Media File Format (`ftyp`) box (HEIC, AVIF, MP4, M4V, MOV).
 */
function sniffIsoBmff(buf: Buffer): MagicByteDetection | null {
  if (buf.length < 12) return null;
  // Bytes 4..7 must be ASCII "ftyp"
  if (
    buf[4] !== 0x66 ||
    buf[5] !== 0x74 ||
    buf[6] !== 0x79 ||
    buf[7] !== 0x70
  ) {
    return null;
  }

  const boxSize = buf.readUInt32BE(0);
  if (boxSize < 12) return null;

  const inspectLimit = Math.min(buf.length, boxSize);
  const majorBrand = buf.subarray(8, 12).toString("latin1");
  const brands: string[] = [majorBrand];

  // Compatible brands begin at offset 16 (after 4-byte minor_version) in 4-byte steps
  for (let off = 16; off + 4 <= inspectLimit; off += 4) {
    brands.push(buf.subarray(off, off + 4).toString("latin1"));
  }

  // Check AVIF before HEIC because AVIF files often also include `mif1`
  if (AVIF_BRANDS.has(majorBrand) || brands.some((b) => AVIF_BRANDS.has(b))) {
    return {
      format: "avif",
      kind: "photo",
      mime: "image/avif",
      compatibleExtensions: ["avif"],
    };
  }

  if (HEIC_BRANDS.has(majorBrand) || brands.some((b) => HEIC_BRANDS.has(b))) {
    return {
      format: "heic",
      kind: "photo",
      mime: "image/heic",
      compatibleExtensions: ["heic"],
    };
  }

  if (MOV_BRANDS.has(majorBrand) || brands.some((b) => MOV_BRANDS.has(b))) {
    return {
      format: "mov",
      kind: "video",
      mime: "video/quicktime",
      compatibleExtensions: ["mov"],
    };
  }

  if (MP4_BRANDS.has(majorBrand) || brands.some((b) => MP4_BRANDS.has(b))) {
    const isM4v = majorBrand === "M4V " || majorBrand === "M4VH" || majorBrand === "M4VP";
    return {
      format: "mp4",
      kind: "video",
      mime: isM4v ? "video/x-m4v" : "video/mp4",
      compatibleExtensions: ["mp4", "m4v", "mov"],
    };
  }

  return null;
}

/**
 * Inspect AutoCAD Binary or ASCII DXF header within the first 64 bytes.
 */
function sniffDxf(buf: Buffer): MagicByteDetection | null {
  // Binary DXF: "AutoCAD Binary DXF\r\n\x1a\x00"
  const binaryPrefix = "AutoCAD Binary DXF";
  if (
    buf.length >= binaryPrefix.length + 4 &&
    buf.subarray(0, binaryPrefix.length).toString("latin1") === binaryPrefix &&
    buf[binaryPrefix.length] === 0x0d &&
    buf[binaryPrefix.length + 1] === 0x0a &&
    buf[binaryPrefix.length + 2] === 0x1a &&
    buf[binaryPrefix.length + 3] === 0x00
  ) {
    return {
      format: "dxf",
      kind: "document",
      mime: "image/vnd.dxf",
      compatibleExtensions: ["dxf"],
    };
  }

  // ASCII DXF: reject binary/control bytes other than CR/LF/TAB
  let offset = 0;
  if (
    buf.length >= 3 &&
    buf[0] === 0xef &&
    buf[1] === 0xbb &&
    buf[2] === 0xbf
  ) {
    offset = 3;
  }
  const slice = buf.subarray(offset, Math.min(buf.length, 64));
  for (let i = 0; i < slice.length; i += 1) {
    const b = slice[i];
    if (b === 0x00 || (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)) {
      return null;
    }
  }

  const lines = slice
    .toString("latin1")
    .split(/\r?\n/)
    .map((line) => line.trim());

  // Standard ASCII DXF starts with group code "0" followed by "SECTION",
  // or a comment group code "999" followed by a comment line.
  if (
    (lines[0] === "0" && lines[1] === "SECTION") ||
    (lines[0] === "999" && lines.length >= 2 && lines[1].length > 0)
  ) {
    return {
      format: "dxf",
      kind: "document",
      mime: "image/vnd.dxf",
      compatibleExtensions: ["dxf"],
    };
  }

  return null;
}

/**
 * Sniff an allowed Mirasa media format purely from the leading header bytes
 * (first <= 64 bytes). Returns null if unrecognized or hostile.
 */
export function sniffMagicBytes(
  input: Buffer | Uint8Array,
): MagicByteDetection | null {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.length < 3) return null;
  if (hasHostileSignature(buf)) return null;

  // 1. JPEG: FF D8 FF
  if (startsWithBytes(buf, [0xff, 0xd8, 0xff])) {
    return {
      format: "jpeg",
      kind: "photo",
      mime: "image/jpeg",
      compatibleExtensions: ["jpg", "jpeg"],
    };
  }

  // 2. PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWithBytes(buf, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return {
      format: "png",
      kind: "photo",
      mime: "image/png",
      compatibleExtensions: ["png"],
    };
  }

  // 3. WebP: "RIFF" .... "WEBP"
  if (
    buf.length >= 12 &&
    startsWithBytes(buf, [0x52, 0x49, 0x46, 0x46]) &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return {
      format: "webp",
      kind: "photo",
      mime: "image/webp",
      compatibleExtensions: ["webp"],
    };
  }

  // 4. ISOBMFF (HEIC / AVIF / MP4 / M4V / MOV)
  const iso = sniffIsoBmff(buf);
  if (iso) return iso;

  // 5. WebM (EBML header: 1A 45 DF A3)
  if (startsWithBytes(buf, [0x1a, 0x45, 0xdf, 0xa3])) {
    const headerAscii = buf.subarray(0, Math.min(buf.length, 64)).toString("latin1").toLowerCase();
    // Reject explicit Matroska containers that are not WebM
    if (headerAscii.includes("matroska") && !headerAscii.includes("webm")) {
      return null;
    }
    return {
      format: "webm",
      kind: "video",
      mime: "video/webm",
      compatibleExtensions: ["webm"],
    };
  }

  // 6. PDF: "%PDF-"
  if (startsWithBytes(buf, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return {
      format: "pdf",
      kind: "document",
      mime: "application/pdf",
      compatibleExtensions: ["pdf"],
    };
  }

  // 7. AutoCAD DWG: "AC10" + two ASCII digits (e.g. AC1015, AC1024, AC1032)
  if (
    buf.length >= 6 &&
    startsWithBytes(buf, [0x41, 0x43, 0x31, 0x30]) &&
    buf[4] >= 0x30 &&
    buf[4] <= 0x39 &&
    buf[5] >= 0x30 &&
    buf[5] <= 0x39
  ) {
    return {
      format: "dwg",
      kind: "document",
      mime: "image/vnd.dwg",
      compatibleExtensions: ["dwg"],
    };
  }

  // 8. AutoCAD DXF (Binary or ASCII)
  const dxf = sniffDxf(buf);
  if (dxf) return dxf;

  return null;
}

/**
 * Validate leading header bytes against the asset's declared `kind` and `ext`.
 * Rejects spoofed extensions (e.g. HTML/EXE/SVG renamed to `.jpg`, or PDF as `.png`).
 */
export function validateUploadedMagicBytes(
  header: Buffer | Uint8Array,
  expected: { kind: MediaKind; ext: AllowedExtension },
): MagicByteValidationResult {
  const buf = Buffer.isBuffer(header) ? header : Buffer.from(header);
  if (buf.length === 0) {
    return { ok: false, reason: "empty_header" };
  }
  if (hasHostileSignature(buf)) {
    return { ok: false, reason: "hostile_signature" };
  }

  const detection = sniffMagicBytes(buf);
  if (!detection) {
    return { ok: false, reason: "unrecognized_magic_bytes" };
  }

  if (detection.kind !== expected.kind) {
    return {
      ok: false,
      reason: "kind_mismatch",
      detectedFormat: detection.format,
      detectedMime: detection.mime,
    };
  }

  if (!detection.compatibleExtensions.includes(expected.ext)) {
    return {
      ok: false,
      reason: "extension_mismatch",
      detectedFormat: detection.format,
      detectedMime: detection.mime,
    };
  }

  return { ok: true, detection };
}
