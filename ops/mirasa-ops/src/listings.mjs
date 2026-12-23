/**
 * `mirasa-ops rollback <slug> --to <version>`
 * `mirasa-ops unpublish <slug> --reason "..."`
 */

import { opsApiRequest } from "./http.mjs";

const SLUG_RE = /^[a-z0-9][a-z0-9-]{2,62}$/;

function assertValidSlug(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
    throw new Error(`Invalid listing slug: ${slug}`);
  }
}

export async function rollbackListing(
  slug,
  {
    toVersion,
    expectedCurrentVersion,
    reason,
    requestId,
    apiUrl,
    token,
    ingressSecret,
    account,
    fetchImpl = fetch,
  } = {},
) {
  assertValidSlug(slug);
  const versionNum = Number.parseInt(String(toVersion ?? ""), 10);
  if (!Number.isInteger(versionNum) || versionNum < 1) {
    throw new Error("Missing or invalid --to <version> (positive integer)");
  }

  const body = {
    to_version: versionNum,
    ...(expectedCurrentVersion !== undefined
      ? { expected_current_version: Number(expectedCurrentVersion) }
      : {}),
    ...(reason ? { reason } : {}),
    ...(requestId ? { request_id: requestId } : {}),
  };

  return opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "POST",
    endpoint: `/api/ops/listings/${encodeURIComponent(slug)}/rollback`,
    body,
    fetchImpl,
  });
}

export async function unpublishListing(
  slug,
  {
    reason,
    requestId,
    apiUrl,
    token,
    ingressSecret,
    account,
    fetchImpl = fetch,
  } = {},
) {
  assertValidSlug(slug);
  const trimmedReason = String(reason ?? "").trim();
  if (!trimmedReason) {
    throw new Error("Missing required --reason for unpublish");
  }

  const body = {
    reason: trimmedReason,
    ...(requestId ? { request_id: requestId } : {}),
  };

  return opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "POST",
    endpoint: `/api/ops/listings/${encodeURIComponent(slug)}/unpublish`,
    body,
    fetchImpl,
  });
}
