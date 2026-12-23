import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { inspectJpegMetadata } from "../src/jpeg-metadata.mjs";
import { sanitizeMediaDirectory, sanitizePhotoFile } from "../src/sanitize.mjs";

const TRAILER = Buffer.from("SEFH private capture data SEFT");

test("sanitization cannot overwrite the original through an alias", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mirasa-sanitize-"));
  try {
    const photo = phonePhoto(dir, 1);
    const original = readFileSync(photo);
    const link = path.join(dir, "linked.jpg");
    symlinkSync(photo, link);
    assert.throws(() => sanitizeMediaDirectory(dir, dir), /separate output directory/);
    for (const file of [link, photo]) assert.throws(() => sanitizePhotoFile(photo, file), /separate output file/);
    assert.deepEqual(readFileSync(photo), original);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** A wide JPEG with an EXIF orientation, a comment, and a phone's data after its end. */
function phonePhoto(dir, orientation) {
  const plain = path.join(dir, "plain.jpg");
  execFileSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc=s=96x64:d=1", "-frames:v", "1", plain]);
  const jpeg = readFileSync(plain);
  const tiff = Buffer.from("4d4d002a00000008000101120003000000010000000000000000", "hex");
  tiff.writeUInt16BE(orientation, 18);
  const payload = Buffer.concat([Buffer.from("Exif\0\0"), tiff]);
  const head = Buffer.from([0xff, 0xe1, 0, payload.length + 2]);
  const photo = path.join(dir, `phone-${orientation}.jpg`);
  writeFileSync(photo, Buffer.concat([jpeg.subarray(0, 2), head, payload, jpeg.subarray(2), TRAILER]));
  return photo;
}

test("a phone photo loses its metadata and everything after the picture", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mirasa-sanitize-"));
  try {
    for (const [orientation, width, height] of [[1, 96, 64], [6, 64, 96]]) {
      const photo = phonePhoto(dir, orientation);
      const before = inspectJpegMetadata(readFileSync(photo));
      assert.equal(before.validJpeg, false);
      assert.equal(before.orientation, orientation);
      const out = path.join(dir, `clean-${orientation}.jpg`);
      const result = sanitizePhotoFile(photo, out);
      const bytes = readFileSync(out);
      assert.deepEqual(inspectJpegMetadata(bytes).findings, []);
      assert.equal(bytes.includes("SEF"), false);
      assert.deepEqual([result.width, result.height], [width, height]);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a picture that never ends is refused", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "mirasa-sanitize-"));
  try {
    const photo = phonePhoto(dir, 1);
    const bytes = readFileSync(photo);
    writeFileSync(photo, bytes.subarray(0, bytes.length - TRAILER.length - 40));
    assert.throws(() => sanitizePhotoFile(photo, path.join(dir, "out.jpg")), /Invalid JPEG/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
