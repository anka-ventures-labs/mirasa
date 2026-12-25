/**
 * Pure binary JPEG metadata inspection, EXIF orientation parsing,
 * lossless JPEG metadata stripping, and MP4 faststart/metadata checks.
 * Zero external npm dependencies.
 */

import { execFile, execFileSync } from "node:child_process";
import { openSync, readSync, closeSync, statSync } from "node:fs";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

const EXIF_SIG = Buffer.from("Exif\0\0", "ascii");
const XMP_SIG = Buffer.from("http://ns.adobe.com/xap/1.0/\0", "ascii");
const XMP_EXT_SIG = Buffer.from("http://ns.adobe.com/xmp/extension/\0", "ascii");
const ICC_SIG = Buffer.from("ICC_PROFILE\0", "ascii");
const JFIF_SIG = Buffer.from("JFIF\0", "ascii");
const ADOBE_SIG = Buffer.from("Adobe", "ascii");

const SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf,
]);

/**
 * Parse TIFF IFD0 inside an `Exif\0\0` APP1 payload to extract:
 * - Orientation tag (0x0112): 1..8 or null
 * - Whether a GPSInfoIFDPointer tag (0x8825) is present
 */
function parseExifTiffHeader(payload) {
  let orientation = null;
  let hasGps = false;

  if (payload.length < 14 || !payload.subarray(0, 6).equals(EXIF_SIG)) {
    return { orientation, hasGps };
  }

  const tiff = payload.subarray(6);
  if (tiff.length < 8) return { orientation, hasGps };

  const byteOrder = tiff.subarray(0, 2).toString("ascii");
  const littleEndian = byteOrder === "II";
  if (!littleEndian && byteOrder !== "MM") {
    return { orientation, hasGps };
  }

  const readU16 = (off) =>
    littleEndian ? tiff.readUInt16LE(off) : tiff.readUInt16BE(off);
  const readU32 = (off) =>
    littleEndian ? tiff.readUInt32LE(off) : tiff.readUInt32BE(off);

  const magic = readU16(2);
  if (magic !== 0x002a) return { orientation, hasGps };

  const ifdOffset = readU32(4);
  if (ifdOffset < 8 || ifdOffset + 2 > tiff.length) {
    return { orientation, hasGps };
  }

  const entryCount = readU16(ifdOffset);
  let pos = ifdOffset + 2;
  for (let i = 0; i < entryCount; i += 1) {
    if (pos + 12 > tiff.length) break;
    const tag = readU16(pos);
    if (tag === 0x0112) {
      // Orientation: SHORT (type 3), count 1, value in first 2 bytes of value/offset field
      const val = readU16(pos + 8);
      if (val >= 1 && val <= 8) {
        orientation = val;
      }
    } else if (tag === 0x8825) {
      hasGps = true;
    }
    pos += 12;
  }

  return { orientation, hasGps };
}

/**
 * Inspect a JPEG Buffer for dimensions, EXIF orientation, and forbidden metadata markers
 * (APP1 EXIF/GPS/XMP, APP13 IPTC, COM comments, non-ICC APP2, unknown APPn).
 */
export function inspectJpegMetadata(buf) {
  const findings = [];
  let width = null;
  let height = null;
  let orientation = null;
  let hasExif = false;
  let hasGps = false;
  let hasXmp = false;
  let hasIccProfile = false;

  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return {
      validJpeg: false,
      hasForbiddenMetadata: false,
      width,
      height,
      orientation,
      hasExif,
      hasGps,
      hasXmp,
      hasIccProfile,
      findings: ["Not a valid JPEG (missing SOI 0xFFD8)"],
    };
  }

  let offset = 2;
  let sawScan = false;
  let complete = false;
  // Where the picture ends. Some phones append private data of their own after it.
  let end = null;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      return {
        validJpeg: false,
        hasForbiddenMetadata: findings.length > 0,
        width,
        height,
        orientation,
        hasExif,
        hasGps,
        hasXmp,
        hasIccProfile,
        findings: [...findings, `Malformed JPEG marker byte at offset ${offset}`],
      };
    }

    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;

    const marker = buf[offset];
    offset += 1;

    if (marker === 0xd9) {
      complete = sawScan && offset === buf.length;
      if (sawScan) end = offset;
      break; // EOI
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue; // Standalone markers
    }
    if (offset + 2 > buf.length) {
      return {
        validJpeg: false,
        hasForbiddenMetadata: findings.length > 0,
        width,
        height,
        orientation,
        hasExif,
        hasGps,
        hasXmp,
        hasIccProfile,
        findings: [...findings, "Truncated JPEG segment header"],
      };
    }

    const segmentLen = buf.readUInt16BE(offset);
    if (segmentLen < 2 || offset + segmentLen > buf.length) {
      return {
        validJpeg: false,
        hasForbiddenMetadata: findings.length > 0,
        width,
        height,
        orientation,
        hasExif,
        hasGps,
        hasXmp,
        hasIccProfile,
        findings: [...findings, `Invalid JPEG segment length ${segmentLen}`],
      };
    }

    const payload = buf.subarray(offset + 2, offset + segmentLen);

    if (SOF_MARKERS.has(marker) && payload.length >= 5 && width === null) {
      height = payload.readUInt16BE(1);
      width = payload.readUInt16BE(3);
    } else if (marker === 0xe1) {
      if (payload.subarray(0, EXIF_SIG.length).equals(EXIF_SIG)) {
        hasExif = true;
        const parsed = parseExifTiffHeader(payload);
        if (parsed.orientation !== null && orientation === null) {
          orientation = parsed.orientation;
        }
        if (parsed.hasGps) {
          hasGps = true;
          findings.push("APP1/EXIF with GPSInfoIFD present");
        } else {
          findings.push("APP1/EXIF metadata segment present");
        }
      } else if (
        payload.subarray(0, XMP_SIG.length).equals(XMP_SIG) ||
        payload.subarray(0, XMP_EXT_SIG.length).equals(XMP_EXT_SIG)
      ) {
        hasXmp = true;
        findings.push("APP1/XMP metadata segment present");
      } else {
        findings.push("APP1 metadata segment present");
      }
    } else if (marker === 0xe2) {
      if (payload.subarray(0, ICC_SIG.length).equals(ICC_SIG)) {
        hasIccProfile = true;
      } else {
        findings.push("APP2 non-ICC metadata segment present");
      }
    } else if (marker === 0xed) {
      findings.push("APP13/IPTC metadata segment present");
    } else if (marker === 0xfe) {
      findings.push("COM comment segment present");
    } else if (marker >= 0xe3 && marker <= 0xef && marker !== 0xee) {
      findings.push(`APP${marker - 0xe0} metadata segment present`);
    }

    offset += segmentLen;
    if (marker === 0xda) {
      // Progressive JPEGs may carry APP1 between scans. Skip entropy bytes,
      // stuffed FF and restart markers, then resume inspecting every segment.
      sawScan = true;
      while (offset < buf.length) {
        const next = buf.indexOf(0xff, offset);
        if (next < 0) { offset = buf.length; break; }
        offset = next;
        while (buf[offset + 1] === 0xff) offset++;
        const code = buf[offset + 1];
        if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) break;
        offset += 2;
      }
    }
  }
  if (!complete) findings.push("Incomplete JPEG or trailing data");

  return {
    validJpeg: complete,
    end,
    hasForbiddenMetadata: findings.length > 0,
    width,
    height,
    orientation,
    hasExif,
    hasGps,
    hasXmp,
    hasIccProfile,
    findings,
  };
}

/**
 * Losslessly strip all metadata segments (APP1 EXIF/GPS/XMP, APP13 IPTC, COM,
 * non-ICC APP2, unknown APPn) from a normal-orientation JPEG without re-encoding.
 * Keeps SOI, JFIF APP0, safe ICC_PROFILE APP2, Adobe APP14, DQT, DHT, DRI, SOF*,
 * and SOS + scan payload through EOI.
 */
export function stripJpegMetadataLossless(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    throw new Error("Cannot strip metadata: input is not a valid JPEG");
  }

  const outChunks = [Buffer.from([0xff, 0xd8])];
  let offset = 2;

  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      throw new Error(`Malformed JPEG stream at offset ${offset}`);
    }

    const markerStart = offset;
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;

    const marker = buf[offset];
    offset += 1;

    if (marker === 0xd9) {
      outChunks.push(Buffer.from([0xff, 0xd9]));
      break;
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      outChunks.push(Buffer.from([0xff, marker]));
      continue;
    }

    if (marker === 0xda) {
      // SOS and remainder of entropy-coded bitstream through EOI
      outChunks.push(buf.subarray(markerStart));
      break;
    }

    if (offset + 2 > buf.length) {
      throw new Error("Truncated JPEG segment length");
    }

    const segmentLen = buf.readUInt16BE(offset);
    if (segmentLen < 2 || offset + segmentLen > buf.length) {
      throw new Error(`Invalid JPEG segment length ${segmentLen}`);
    }

    const payload = buf.subarray(offset + 2, offset + segmentLen);
    const segmentEnd = offset + segmentLen;

    let keep = true;
    if (marker === 0xe0) {
      keep = payload.subarray(0, JFIF_SIG.length).equals(JFIF_SIG);
    } else if (marker === 0xe1) {
      keep = false; // Strip all APP1 (EXIF, GPS, XMP)
    } else if (marker === 0xe2) {
      keep = payload.subarray(0, ICC_SIG.length).equals(ICC_SIG);
    } else if (marker === 0xee) {
      keep = payload.subarray(0, ADOBE_SIG.length).equals(ADOBE_SIG);
    } else if (marker === 0xed || marker === 0xfe || (marker >= 0xe3 && marker <= 0xef)) {
      keep = false;
    }

    if (keep) {
      outChunks.push(Buffer.from([0xff, marker]));
      outChunks.push(buf.subarray(offset, segmentEnd));
    }

    offset = segmentEnd;
  }

  return Buffer.concat(outChunks);
}

const FFPROBE_ARGS = [
  "-v",
  "quiet",
  "-print_format",
  "json",
  "-show_format",
  "-show_streams",
];

const FORBIDDEN_MP4_TAG_RE = /(location|gps|iso6709|make|model|apple|creation_time|com\.apple)/i;

function inspectMp4Boxes(filePath) {
  const size = statSync(filePath).size;
  const fd = openSync(filePath, "r");
  let offset = 0;
  let moovOffset = -1;
  let mdatOffset = -1;
  const headerBuf = Buffer.alloc(16);

  try {
    while (offset + 8 <= size) {
      const readBytes = readSync(fd, headerBuf, 0, Math.min(16, size - offset), offset);
      if (readBytes < 8) break;
      let boxSize = headerBuf.readUInt32BE(0);
      const boxType = headerBuf.subarray(4, 8).toString("ascii");
      if (boxSize === 1 && readBytes >= 16) {
        boxSize = Number(headerBuf.readBigUInt64BE(8));
      } else if (boxSize === 0) {
        boxSize = size - offset;
      }
      if (boxSize < 8) break;
      if (boxType === "moov" && moovOffset === -1) moovOffset = offset;
      if (boxType === "mdat" && mdatOffset === -1) mdatOffset = offset;
      offset += boxSize;
    }
  } finally {
    closeSync(fd);
  }

  const fastStart = moovOffset !== -1 && (mdatOffset === -1 || moovOffset < mdatOffset);
  const findings = fastStart ? [] : ["MP4 moov atom does not precede mdat (not +faststart)"];
  return { validMp4: moovOffset !== -1, fastStart, bytes: size, findings };
}

function finalizeMp4Inspection(base, ffprobeRaw) {
  let width = null;
  let height = null;
  let durationSec = null;
  let codec = null;
  let audioStripped = true;
  const findings = [...base.findings];

  if (ffprobeRaw) {
    try {
      const parsed = JSON.parse(ffprobeRaw);
      const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
      const audioStreams = streams.filter((s) => s.codec_type === "audio");
      const videoStream = streams.find((s) => s.codec_type === "video");

      if (audioStreams.length > 0) {
        audioStripped = false;
        findings.push(`Video retains ${audioStreams.length} audio stream(s)`);
      }
      if (!videoStream) {
        findings.push("Video contains no video stream");
      } else {
        codec = videoStream.codec_name || null;
        width = Number(videoStream.width) || null;
        height = Number(videoStream.height) || null;
        if (codec !== "h264") {
          findings.push(`Expected h264 video codec, got ${codec}`);
        }
      }

      const rawDur = Number(parsed.format?.duration ?? videoStream?.duration);
      if (Number.isFinite(rawDur) && rawDur > 0) {
        durationSec = Math.round(rawDur * 100) / 100;
      }

      for (const key of Object.keys(parsed.format?.tags ?? {})) {
        if (FORBIDDEN_MP4_TAG_RE.test(key)) {
          findings.push(`Forbidden MP4 metadata tag present: ${key}`);
        }
      }
    } catch {
      // ffprobe output invalid; rely on box inspection
    }
  }

  return {
    validMp4: base.validMp4,
    fastStart: base.fastStart,
    audioStripped,
    codec,
    width,
    height,
    durationSec,
    bytes: base.bytes,
    findings,
  };
}

/**
 * Inspect top-level MP4 boxes to confirm `moov` appears before `mdat` (+faststart),
 * and optionally inspect streams/metadata with `ffprobe`.
 */
export function inspectMp4File(filePath, { useFfprobe = true } = {}) {
  const base = inspectMp4Boxes(filePath);
  let raw = null;
  if (useFfprobe) {
    try {
      raw = execFileSync("ffprobe", [...FFPROBE_ARGS, filePath], {
        encoding: "utf8",
        timeout: 15_000,
      });
    } catch {
      // ffprobe unavailable or failed; rely on box inspection
    }
  }
  return finalizeMp4Inspection(base, raw);
}

/** Async counterpart so `ffprobe` runs off the event loop in parallel with other checks. */
export async function inspectMp4FileAsync(filePath, { useFfprobe = true } = {}) {
  const base = inspectMp4Boxes(filePath);
  let raw = null;
  if (useFfprobe) {
    try {
      const { stdout } = await execFileAsync("ffprobe", [...FFPROBE_ARGS, filePath], {
        encoding: "utf8",
        timeout: 15_000,
      });
      raw = stdout;
    } catch {
      // ffprobe unavailable or failed; rely on box inspection
    }
  }
  return finalizeMp4Inspection(base, raw);
}
