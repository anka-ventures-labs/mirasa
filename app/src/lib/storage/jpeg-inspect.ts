/**
 * Pure binary JPEG metadata inspector (zero external dependencies).
 * Used server-side as defense-in-depth during pilot publish promotion to verify
 * that no published photo retains EXIF, GPS, XMP, IPTC, or comment segments (§6.2 T23, §7.2).
 */

export interface JpegInspectionResult {
  validJpeg: boolean;
  hasForbiddenMetadata: boolean;
  findings: string[];
}

const ICC_PROFILE_SIG = Buffer.from("ICC_PROFILE\0", "ascii");
const EXIF_SIG = Buffer.from("Exif\0\0", "ascii");
const XMP_SIG = Buffer.from("http://ns.adobe.com/xap/1.0/\0", "ascii");
const XMP_EXT_SIG = Buffer.from("http://ns.adobe.com/xmp/extension/\0", "ascii");

export function inspectJpegBufferMetadata(buf: Buffer): JpegInspectionResult {
  const findings: string[] = [];

  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) {
    return {
      validJpeg: false,
      hasForbiddenMetadata: false,
      findings: ["Not a valid JPEG (missing SOI 0xFFD8)"],
    };
  }

  let offset = 2;
  let sawScan = false;
  let complete = false;
  while (offset < buf.length) {
    if (buf[offset] !== 0xff) {
      return {
        validJpeg: false,
        hasForbiddenMetadata: findings.length > 0,
        findings: [...findings, `Unexpected non-marker byte at offset ${offset}`],
      };
    }

    // Skip 0xFF fill bytes
    while (offset < buf.length && buf[offset] === 0xff) {
      offset += 1;
    }
    if (offset >= buf.length) break;

    const marker = buf[offset];
    offset += 1;

    // EOI or standalone markers without length
    if (marker === 0xd9) {
      complete = sawScan && offset === buf.length;
      break;
    }
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }

    if (offset + 2 > buf.length) {
      return {
        validJpeg: false,
        hasForbiddenMetadata: findings.length > 0,
        findings: [...findings, "Truncated JPEG segment length"],
      };
    }

    const segmentLen = buf.readUInt16BE(offset);
    if (segmentLen < 2 || offset + segmentLen > buf.length) {
      return {
        validJpeg: false,
        hasForbiddenMetadata: findings.length > 0,
        findings: [...findings, `Invalid JPEG segment length ${segmentLen}`],
      };
    }

    const payload = buf.subarray(offset + 2, offset + segmentLen);

    if (marker === 0xe1) {
      if (payload.subarray(0, EXIF_SIG.length).equals(EXIF_SIG)) {
        findings.push("APP1/EXIF metadata segment present");
      } else if (
        payload.subarray(0, XMP_SIG.length).equals(XMP_SIG) ||
        payload.subarray(0, XMP_EXT_SIG.length).equals(XMP_EXT_SIG)
      ) {
        findings.push("APP1/XMP metadata segment present");
      } else {
        findings.push("APP1 metadata segment present");
      }
    } else if (marker === 0xed) {
      findings.push("APP13/IPTC Photoshop metadata segment present");
    } else if (marker === 0xfe) {
      findings.push("COM JPEG comment segment present");
    } else if (marker === 0xe2) {
      if (!payload.subarray(0, ICC_PROFILE_SIG.length).equals(ICC_PROFILE_SIG)) {
        findings.push("APP2 non-ICC metadata segment present");
      }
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
    hasForbiddenMetadata: findings.length > 0,
    findings,
  };
}
