/**
 * Operator job fulfilment commands for `mirasa-ops` (§7.2):
 *   - queue [--state submitted]
 *   - show <jobId>
 *   - accept <jobId>
 *   - reject <jobId> --reason "..."
 *   - ask <jobId> --question "..."
 *   - review <jobId>
 *   - pull <jobId> [--dir ~/mirasa-jobs]
 */

import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalizeJson, sha256Hex } from "./bundle.mjs";
import { opsApiRequest } from "./http.mjs";
import { sanitizeMediaDirectory } from "./sanitize.mjs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const SAFE_MEDIA_FILE_RE =
  /^media\/(photo|video|document)-[0-9]{2}-[0-9a-f]{8}\.(jpeg|jpg|png|webp|heic|avif|mov|mp4|m4v|webm|pdf|dwg|dxf)$/;

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const DEFAULT_INTAKE_PY = path.join(REPO_ROOT, "pipeline", "intake.py");

function assertValidJobId(jobId) {
  if (typeof jobId !== "string" || !UUID_RE.test(jobId)) {
    throw new Error(`Invalid jobId (expected UUID): ${jobId}`);
  }
}

function expandHomeDir(dirPath) {
  if (!dirPath) return path.join(os.homedir(), "mirasa-jobs");
  if (dirPath === "~") return os.homedir();
  if (dirPath.startsWith("~/")) {
    return path.join(os.homedir(), dirPath.slice(2));
  }
  return dirPath;
}

function assertNotSymlink(targetPath) {
  if (existsSync(targetPath)) {
    const st = lstatSync(targetPath);
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing to operate through symlink: ${targetPath}`);
    }
  }
}

export async function fetchJobQueue({
  state,
  limit,
  apiUrl,
  token,
  ingressSecret,
  account,
  fetchImpl = fetch,
} = {}) {
  const params = new URLSearchParams();
  if (state) params.set("status", state);
  if (limit !== undefined) params.set("limit", String(limit));
  const qs = params.toString();
  const endpoint = qs ? `/api/ops/jobs?${qs}` : "/api/ops/jobs";
  return opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "GET",
    endpoint,
    fetchImpl,
  });
}

export async function fetchJobDetail(
  jobId,
  { apiUrl, token, ingressSecret, account, fetchImpl = fetch } = {},
) {
  assertValidJobId(jobId);
  return opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "GET",
    endpoint: `/api/ops/jobs/${encodeURIComponent(jobId)}`,
    fetchImpl,
  });
}

export async function transitionJob(
  jobId,
  {
    action,
    reason,
    question,
    note,
    expectedRevision,
    requestId,
    apiUrl,
    token,
    ingressSecret,
    account,
    fetchImpl = fetch,
  } = {},
) {
  assertValidJobId(jobId);
  let revision = expectedRevision;
  if (revision === undefined) {
    const detail = await fetchJobDetail(jobId, {
      apiUrl,
      token,
      ingressSecret,
      account,
      fetchImpl,
    });
    revision = Number(detail?.job?.revision);
    if (!Number.isInteger(revision) || revision < 1) {
      throw new Error(`Could not resolve current revision for job ${jobId}`);
    }
  }

  const body = {
    action,
    expected_revision: revision,
    ...(reason ? { reason } : {}),
    ...(question ? { question } : {}),
    ...(note ? { note } : {}),
    ...(requestId ? { request_id: requestId } : {}),
  };

  return opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "POST",
    endpoint: `/api/ops/jobs/${encodeURIComponent(jobId)}/transition`,
    body,
    fetchImpl,
  });
}

/**
 * `mirasa-ops pull <jobId> [--dir ~/mirasa-jobs]` (§7.2):
 *
 * 1. Calls `POST /api/ops/jobs/<jobId>/pull` to assign/lock the job and obtain
 *    the frozen `mirasa.intake/1` bundle plus short-lived signed GET URLs.
 * 2. Verifies bundle job_id and canonical SHA-256 digest before writing anything.
 * 3. Creates an owner-only (`0700`) fresh job directory (refusing symlinks &
 *    overwrites), downloads private media to safe generated filenames, verifies
 *    exact byte sizes & SHA-256 digests (aborting & cleaning up on mismatch),
 *    and writes `listing.json` & `SHA256SUMS`.
 * 4. Runs `sanitizeMediaDirectory` into `<jobDir>/media-public/`.
 * 5. Runs `python3 pipeline/intake.py <mediaDir> --listing <listingPath>` and
 *    returns the next manual `AGENTS.md` commands WITHOUT executing Astra.
 */
export async function pullJob(
  jobId,
  {
    dir,
    expectedRevision,
    expiresInSeconds,
    requestId,
    skipIntake = false,
    pythonBin = "python3",
    intakeScriptPath = DEFAULT_INTAKE_PY,
    apiUrl,
    token,
    ingressSecret,
    account,
    fetchImpl = fetch,
  } = {},
) {
  assertValidJobId(jobId);

  const absBaseDir = path.resolve(expandHomeDir(dir));
  assertNotSymlink(absBaseDir);

  const jobDir = path.resolve(absBaseDir, jobId);
  if (path.dirname(jobDir) !== absBaseDir) {
    throw new Error(`Refusing unsafe job directory path: ${jobDir}`);
  }
  assertNotSymlink(jobDir);
  if (existsSync(jobDir)) {
    throw new Error(
      `Refusing to overwrite existing job directory: ${jobDir} (use a fresh --dir or remove the old folder first)`,
    );
  }

  const pullBody = {
    ...(expectedRevision !== undefined
      ? { expected_revision: expectedRevision }
      : {}),
    ...(expiresInSeconds !== undefined
      ? { expires_in_seconds: expiresInSeconds }
      : {}),
    ...(requestId ? { request_id: requestId } : {}),
  };

  const pullData = await opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "POST",
    endpoint: `/api/ops/jobs/${encodeURIComponent(jobId)}/pull`,
    body: pullBody,
    fetchImpl,
  });

  const bundle = pullData?.bundle;
  const expectedBundleSha = pullData?.bundle_sha256;
  if (!bundle || typeof bundle !== "object") {
    throw new Error("Pull response missing frozen bundle");
  }
  if (bundle.job_id !== jobId) {
    throw new Error(
      `Frozen bundle job_id mismatch: expected ${jobId}, got ${bundle.job_id}`,
    );
  }
  const actualBundleSha = sha256Hex(
    Buffer.from(canonicalizeJson(bundle), "utf8"),
  );
  if (expectedBundleSha && actualBundleSha !== expectedBundleSha) {
    throw new Error(
      `Frozen bundle SHA-256 mismatch: expected ${expectedBundleSha}, got ${actualBundleSha}`,
    );
  }

  const mediaList = Array.isArray(pullData.media) ? pullData.media : [];

  // Validate every target media filename BEFORE touching the filesystem
  for (const item of mediaList) {
    if (
      typeof item?.file !== "string" ||
      !SAFE_MEDIA_FILE_RE.test(item.file)
    ) {
      throw new Error(
        `Rejected unsafe or traversal media filename from server: ${item?.file}`,
      );
    }
    if (
      typeof item?.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(item.sha256)
    ) {
      throw new Error(`Invalid expected sha256 for ${item.file}`);
    }
    if (!Number.isInteger(item?.bytes) || item.bytes <= 0) {
      throw new Error(`Invalid expected byte length for ${item.file}`);
    }
    if (typeof item?.download_url !== "string" || item.download_url.length === 0) {
      throw new Error(`Missing signed download URL for ${item.file}`);
    }
  }

  mkdirSync(absBaseDir, { recursive: true, mode: 0o700 });
  const mediaDir = path.join(jobDir, "media");
  const mediaPublicDir = path.join(jobDir, "media-public");

  mkdirSync(jobDir, { mode: 0o700 });
  chmodSync(jobDir, 0o700);
  mkdirSync(mediaDir, { mode: 0o700 });
  chmodSync(mediaDir, 0o700);
  mkdirSync(mediaPublicDir, { mode: 0o700 });
  chmodSync(mediaPublicDir, 0o700);

  const checksumEntries = [];

  try {
    const listingPath = path.join(jobDir, "listing.json");
    const listingBuf = Buffer.from(
      `${JSON.stringify(bundle, null, 2)}\n`,
      "utf8",
    );
    writeFileSync(listingPath, listingBuf, { mode: 0o600, flag: "wx" });
    checksumEntries.push({
      file: "listing.json",
      sha256: sha256Hex(listingBuf),
    });

    const downloaded = [];
    for (const item of mediaList) {
      const destPath = path.resolve(jobDir, item.file);
      if (!destPath.startsWith(mediaDir + path.sep)) {
        throw new Error(`Path traversal rejected for media file: ${item.file}`);
      }

      const res = await fetchImpl(item.download_url, { method: "GET" });
      if (!res.ok) {
        throw new Error(
          `Failed to download private asset ${item.file} (HTTP ${res.status})`,
        );
      }

      const buf = Buffer.from(await res.arrayBuffer());
      const actualSha = sha256Hex(buf);
      if (buf.byteLength !== item.bytes) {
        throw new Error(
          `Size mismatch for ${item.file}: expected ${item.bytes} bytes, got ${buf.byteLength} bytes`,
        );
      }
      if (actualSha !== item.sha256) {
        throw new Error(
          `SHA-256 digest mismatch for ${item.file}: expected ${item.sha256}, got ${actualSha}`,
        );
      }

      writeFileSync(destPath, buf, { mode: 0o600, flag: "wx" });
      checksumEntries.push({ file: item.file, sha256: actualSha });
      downloaded.push({
        file: item.file,
        kind: item.kind,
        bytes: buf.byteLength,
        sha256: actualSha,
      });
    }

    checksumEntries.sort((a, b) => a.file.localeCompare(b.file));
    const sumsContent = `${checksumEntries
      .map((e) => `${e.sha256}  ${e.file}`)
      .join("\n")}\n`;
    const sumsPath = path.join(jobDir, "SHA256SUMS");
    writeFileSync(sumsPath, sumsContent, { mode: 0o600, flag: "wx" });

    // Sanitize all pulled photos & videos into media-public/
    const sanitized = sanitizeMediaDirectory(mediaDir, mediaPublicDir);

    // Run pipeline/intake.py locally (read-only local inspection; never invokes Astra)
    let intakeResult = null;
    if (!skipIntake && existsSync(intakeScriptPath)) {
      const rawOut = execFileSync(
        pythonBin,
        [intakeScriptPath, mediaDir, "--listing", listingPath],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 30_000,
        },
      );
      intakeResult = JSON.parse(rawOut);
    }

    const extractOutDir = path.join(jobDir, "extract");
    const nextCommands = [
      `python3 pipeline/extract.py --media "${mediaDir}" --listing "${listingPath}" --out "${extractOutDir}"`,
      `# Stage gallery photos from "${mediaPublicDir}" (sanitized, zero-EXIF), NEVER from "${mediaDir}".`,
      `# Reconstruct manually in your Codex Astra session following skills/mirasa-apartment-reconstruction/SKILL.md.`,
    ];

    return {
      ok: true,
      job_id: jobId,
      status: pullData.status,
      revision: pullData.revision,
      operator: pullData.operator,
      resumed: Boolean(pullData.resumed),
      bundle_sha256: actualBundleSha,
      jobDir,
      listingPath,
      mediaDir,
      mediaPublicDir,
      sumsPath,
      downloaded,
      sanitized: {
        photoCount: sanitized.photos.length,
        videoCount: sanitized.videos.length,
        photos: sanitized.photos.map((p) => ({
          source: p.source,
          output: p.output,
          sha256: p.sha256,
          bytes: p.bytes,
          exifStripped: p.exifStripped,
        })),
        videos: sanitized.videos.map((v) => ({
          source: v.source,
          output: v.output,
          sha256: v.sha256,
          bytes: v.bytes,
          audioStripped: v.audioStripped,
          fastStart: v.fastStart,
        })),
      },
      intake: intakeResult,
      nextCommands,
    };
  } catch (err) {
    // Clean up partial/corrupt job directory on digest or sanitization failure
    try {
      rmSync(jobDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}
