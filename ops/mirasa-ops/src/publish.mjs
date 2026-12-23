/**
 * `mirasa-ops publish --pilot <buildDir> [--dry-run] [--api-url ...] [--token ...]`
 * `mirasa-ops publish <jobId> <buildDir> [--plan verified|estimated] [--facts f.json] [--dry-run] ...`
 *
 * 1. Runs `buildTourBundle` (which runs `verifyExport` and fails closed on any EXIF/GPS/XMP,
 *    digest mismatch, or missing required Godot/poster/og files).
 * 2. On `--dry-run`, stops cleanly without performing any upload or API mutation.
 * 3. On live publish, requests short-lived scoped PUT URLs from `POST /api/ops/objects/staging-sign`,
 *    uploads every manifest file + `bundle.json`, and commits via `POST /api/ops/pilot/publish`
 *    or `POST /api/ops/jobs/<jobId>/publish`.
 */

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { buildTourBundle, sha256Hex } from "./bundle.mjs";
import { opsApiRequest, resolveOpsConnection } from "./http.mjs";
import { resolveOpsToken } from "./login.mjs";

// The designated pilot listing, for `publish --pilot` without its own flags.
export const PILOT = {
  slug: "zr3-1615",
  listingKey: "0194b8e0-1615-7000-8000-000000000001",
  publicId: "home-c7df42ec5af94f26",
  databaseId: "vn-hn-vop-zr3-1615",
};

/** A shared-engine shell shows nothing until its engine is installed on the tours host. */
function requireEngine(built, engineInstalled) {
  const id = built.verification.summary.sharedEngineId;
  if (id && engineInstalled !== id) {
    throw new Error(
      `This export loads the shared engine /engine/${id}/. Install that folder on the tours host first, then publish with --engine-installed ${id}`,
    );
  }
}

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const RETRY_AFTER_MS = [1000, 4000, 12000];

/**
 * Send one staged file, again if the connection or the server drops it. The signed address takes
 * the same bytes as often as they come, and nothing is public before the commit. A refusal, such
 * as an expired signature, is final.
 */
export async function putStaged(fetchImpl, upload, body, waits = RETRY_AFTER_MS) {
  for (let turn = 0; ; turn += 1) {
    let problem;
    try {
      const res = await fetchImpl(upload.url, {
        method: upload.method || "PUT",
        headers: { ...(upload.headers || {}), "Content-Length": String(body.byteLength) },
        body,
      });
      if (res.ok) return;
      problem = `HTTP ${res.status}`;
      if (res.status < 500 && res.status !== 408 && res.status !== 429) turn = waits.length;
    } catch (error) {
      problem = error.cause?.code ?? error.message;
    }
    if (turn >= waits.length) {
      throw new Error(`Upload failed for staged object '${upload.path}' (${problem})`);
    }
    await new Promise((done) => setTimeout(done, waits[turn]));
  }
}

async function stageBundleObjects({
  built,
  baseUrl,
  authHeaders,
  fetchImpl = fetch,
}) {
  const publicationId = `pub-${built.bundleSha256.slice(0, 16)}-${randomUUID().slice(0, 8)}`;
  const manifestBuf = Buffer.from(built.canonicalManifestJson, "utf8");
  const manifestSha = sha256Hex(manifestBuf);

  const objectsToSign = [
    ...built.manifest.files.map((f) => ({
      path: f.path,
      content_type: f.content_type,
      bytes: f.bytes,
      sha256: f.sha256,
    })),
    {
      path: "bundle.json",
      content_type: "application/json; charset=utf-8",
      bytes: manifestBuf.byteLength,
      sha256: manifestSha,
    },
  ];

  // 1. Request short-lived scoped staging PUT URLs
  const signRes = await fetchImpl(`${baseUrl}/api/ops/objects/staging-sign`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      publication_id: publicationId,
      objects: objectsToSign,
    }),
  });

  if (!signRes.ok) {
    const errText = await signRes.text();
    throw new Error(
      `staging-sign failed with HTTP ${signRes.status}: ${errText}`,
    );
  }

  const signData = await signRes.json();

  // 2. Upload all manifest files + bundle.json directly to signed staging URLs
  for (const upload of signData.uploads) {
    const bodyBuf =
      upload.path === "bundle.json"
        ? manifestBuf
        : readFileSync(built.filePathsMap.get(upload.path));

    await putStaged(fetchImpl, upload, bodyBuf);
  }

  return signData;
}

export async function publishPilot(options) {
  const {
    buildDir,
    dryRun = false,
    apiUrl,
    token: cliToken,
    ingressSecret = process.env.MIRASA_OPS_INGRESS_SECRET?.trim(),
    slug = PILOT.slug,
    listingKey = PILOT.listingKey,
    engineInstalled,
    siteId,
    planStatus,
    planTitle,
    planCheckedAt,
    planSheet,
    planStack,
    planUrl,
    sourceCommit,
    dossierPath,
    account = "default",
    fetchImpl = fetch,
  } = options;

  const built = buildTourBundle(buildDir, {
    listingKey,
    pilot: listingKey === PILOT.listingKey ? PILOT : undefined,
    siteId,
    planStatus,
    planTitle,
    planCheckedAt,
    planSheet,
    planStack,
    planUrl,
    sourceCommit,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      slug,
      site_id: built.manifest.site_id,
      bundle_sha256: built.bundleSha256,
      initial_bytes: built.manifest.initial_bytes,
      file_count: built.manifest.files.length,
      photo_count: built.manifest.photos.length,
      has_video: Boolean(built.manifest.video),
      plan_status: built.manifest.plan.status,
      shared_engine_id: built.verification.summary.sharedEngineId,
      manifest: built.manifest,
    };
  }

  requireEngine(built, engineInstalled);
  const baseUrl = (apiUrl || process.env.MIRASA_OPS_API_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error(
      "Missing --api-url (or MIRASA_OPS_API_URL env var) for live publish",
    );
  }

  const token = resolveOpsToken({ cliToken, account });
  if (!token) {
    throw new Error(
      "Missing ops token: run `mirasa-ops login`, pass --token, or set MIRASA_OPS_TOKEN",
    );
  }

  const authHeaders = {
    Authorization: `Bearer ${token}`,
    "Content-Type": "application/json",
    ...(ingressSecret ? { "X-Mirasa-Ops-Ingress": ingressSecret } : {}),
  };

  const signData = await stageBundleObjects({
    built,
    baseUrl,
    authHeaders,
    fetchImpl,
  });

  // 3. Commit atomically via POST /api/ops/pilot/publish
  const dossier = dossierPath
    ? JSON.parse(readFileSync(dossierPath, "utf8"))
    : undefined;

  const commitRes = await fetchImpl(`${baseUrl}/api/ops/pilot/publish`, {
    method: "POST",
    headers: authHeaders,
    body: JSON.stringify({
      slug,
      staging_prefix: signData.staging_prefix,
      manifest: built.manifest,
      ...(built.verification.summary.sharedEngineId ? { engine_id: built.verification.summary.sharedEngineId } : {}),
      ...(dossier ? { dossier } : {}),
    }),
  });

  const commitBody = await commitRes.json().catch(() => ({}));
  if (!commitRes.ok) {
    throw new Error(
      `pilot/publish failed with HTTP ${commitRes.status}: ${JSON.stringify(commitBody)}`,
    );
  }

  return {
    ok: true,
    dryRun: false,
    ...commitBody,
  };
}

/**
 * `mirasa-ops publish <jobId> <buildDir> [--plan verified|estimated] [--facts f.json] [--dry-run]`
 */
export async function publishJob(options) {
  const {
    jobId,
    buildDir,
    dryRun = false,
    apiUrl,
    token: cliToken,
    ingressSecret = process.env.MIRASA_OPS_INGRESS_SECRET?.trim(),
    slug,
    title,
    expectedRevision,
    engineInstalled,
    listingKey,
    siteId,
    planStatus,
    planTitle,
    planCheckedAt,
    planSheet,
    planStack,
    planUrl,
    sourceCommit,
    factsPath,
    dossierPath,
    requestId,
    account = "default",
    fetchImpl = fetch,
  } = options;

  if (typeof jobId !== "string" || !UUID_RE.test(jobId)) {
    throw new Error(`Invalid jobId (expected UUID): ${jobId}`);
  }

  let facts;
  if (factsPath) {
    const parsedFacts = JSON.parse(readFileSync(factsPath, "utf8"));
    if (
      !parsedFacts ||
      typeof parsedFacts !== "object" ||
      Array.isArray(parsedFacts)
    ) {
      throw new Error(`--facts file must contain a JSON object: ${factsPath}`);
    }
    facts = parsedFacts;
  }

  const dossier = dossierPath
    ? JSON.parse(readFileSync(dossierPath, "utf8"))
    : undefined;

  let resolvedRevision = expectedRevision;
  let resolvedListingKey = listingKey ?? jobId;
  let resolvedSlug = slug;

  if (!dryRun && (resolvedRevision === undefined || !listingKey)) {
    const detail = await opsApiRequest({
      apiUrl,
      token: cliToken,
      ingressSecret,
      account,
      method: "GET",
      endpoint: `/api/ops/jobs/${encodeURIComponent(jobId)}`,
      fetchImpl,
    });
    if (resolvedRevision === undefined) {
      resolvedRevision = Number(detail?.job?.revision);
    }
    if (!listingKey && detail?.job?.listing_id) {
      resolvedListingKey = String(detail.job.listing_id);
    }
    if (!resolvedSlug && detail?.listing?.slug) {
      resolvedSlug = String(detail.listing.slug);
    }
  }

  const built = buildTourBundle(buildDir, {
    listingKey: resolvedListingKey,
    siteId,
    planStatus,
    planTitle,
    planCheckedAt,
    planSheet,
    planStack,
    planUrl,
    sourceCommit,
  });

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      job_id: jobId,
      slug: resolvedSlug ?? null,
      site_id: built.manifest.site_id,
      bundle_sha256: built.bundleSha256,
      initial_bytes: built.manifest.initial_bytes,
      file_count: built.manifest.files.length,
      photo_count: built.manifest.photos.length,
      has_video: Boolean(built.manifest.video),
      plan_status: built.manifest.plan.status,
      shared_engine_id: built.verification.summary.sharedEngineId,
      facts_loaded: Boolean(facts),
      manifest: built.manifest,
    };
  }

  if (!Number.isInteger(resolvedRevision) || resolvedRevision < 1) {
    throw new Error(
      `Missing valid expected revision for job ${jobId} (pass --revision <n>)`,
    );
  }

  requireEngine(built, engineInstalled);
  const conn = resolveOpsConnection({
    apiUrl,
    token: cliToken,
    ingressSecret,
    account,
  });
  const authHeaders = {
    ...conn.headers,
    "Content-Type": "application/json",
  };

  const signData = await stageBundleObjects({
    built,
    baseUrl: conn.baseUrl,
    authHeaders,
    fetchImpl,
  });

  const commitBody = await opsApiRequest({
    apiUrl,
    token: cliToken,
    ingressSecret,
    account,
    method: "POST",
    endpoint: `/api/ops/jobs/${encodeURIComponent(jobId)}/publish`,
    body: {
      expected_revision: resolvedRevision,
      staging_prefix: signData.staging_prefix,
      manifest: built.manifest,
      ...(built.verification.summary.sharedEngineId ? { engine_id: built.verification.summary.sharedEngineId } : {}),
      ...(resolvedSlug ? { slug: resolvedSlug } : {}),
      ...(title ? { title } : {}),
      ...(facts ? { facts } : {}),
      ...(dossier ? { dossier } : {}),
      ...(requestId ? { request_id: requestId } : {}),
    },
    fetchImpl,
  });

  return {
    ok: true,
    dryRun: false,
    ...commitBody,
  };
}
