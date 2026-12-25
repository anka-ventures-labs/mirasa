#!/usr/bin/env node
/**
 * Read a compile.py build the way publishing would, without any network.
 *
 *   node ops/mirasa-ops/tools/check-delivery.mjs <build>            the delivery export
 *   node ops/mirasa-ops/tools/check-delivery.mjs --jpeg <file>...   metadata of pictures
 *
 * The first form runs verify-export, builds the bundle manifest, and reads that manifest
 * with the app's own schema. Prints one JSON object. foundation/verify.py uses both forms.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { buildTourBundle } from "../src/bundle.mjs";
import { inspectJpegMetadata } from "../src/jpeg-metadata.mjs";
import { verifyExportAsync } from "../src/verify-export.mjs";
import { readManifest } from "./app-manifest.mjs";

function pictures(files) {
  return files.map((file) => {
    const found = inspectJpegMetadata(readFileSync(file));
    return {
      file,
      clean: found.validJpeg && !found.hasForbiddenMetadata,
      findings: found.findings,
      width: found.width,
      height: found.height,
    };
  });
}

async function delivery(build) {
  const dir = path.join(build, "delivery");
  const checked = await verifyExportAsync(dir);
  const result = { ok: checked.ok, errors: checked.errors, sidecars: checked.summary.sidecars?.map((s) => s.path) };
  if (!checked.ok) return result;
  if (!existsSync(path.join(dir, "poster.jpg"))) {
    return { ...result, bundle: "not made: the listing has no real picture for a poster" };
  }
  const { manifest, bundleSha256 } = buildTourBundle(dir, { listingKey: "check-only", verification: checked });
  const read = await readManifest();
  if (typeof read === "string") return { ...result, ok: false, errors: [read] };
  const { issues, sha256 } = read(manifest);
  const errors = [...issues];
  if (sha256 !== bundleSha256) errors.push("ops and app canonicalise the manifest differently");
  return {
    ...result,
    ok: errors.length === 0,
    errors,
    bundle: "accepted by app/src/lib/storage/bundle.ts",
    initial_bytes: manifest.initial_bytes,
    files: manifest.files.map((f) => f.path),
  };
}

const [first, ...rest] = process.argv.slice(2);
if (!first) {
  process.stderr.write("Give a build, or --jpeg and files\n");
  process.exit(2);
}
const result = first === "--jpeg" ? pictures(rest) : await delivery(path.resolve(first));
process.stdout.write(`${JSON.stringify(result, null, 1)}\n`);
process.exitCode = Array.isArray(result) || result.ok ? 0 : 1;
