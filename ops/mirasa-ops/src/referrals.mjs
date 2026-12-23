/**
 * `mirasa-ops referrals [--held] [--status ...]`
 * `mirasa-ops referral approve|reject <refereeId> [--note "..."]`
 */

import { opsApiRequest } from "./http.mjs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function listReferrals({
  held = false,
  status,
  limit,
  apiUrl,
  token,
  ingressSecret,
  account,
  fetchImpl = fetch,
} = {}) {
  const params = new URLSearchParams();
  if (held) params.set("held", "true");
  else if (status) params.set("status", status);
  if (limit !== undefined) params.set("limit", String(limit));
  const qs = params.toString();
  const endpoint = qs ? `/api/ops/referrals?${qs}` : "/api/ops/referrals";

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

export async function decideReferral(
  decision,
  refereeId,
  {
    note,
    reason,
    requestId,
    apiUrl,
    token,
    ingressSecret,
    account,
    fetchImpl = fetch,
  } = {},
) {
  if (decision !== "approve" && decision !== "reject") {
    throw new Error(`Invalid referral decision '${decision}': expected approve or reject`);
  }
  if (typeof refereeId !== "string" || !UUID_RE.test(refereeId)) {
    throw new Error(`Invalid refereeId (expected UUID): ${refereeId}`);
  }

  const body = {
    decision,
    ...(note ? { note } : {}),
    ...(reason && !note ? { reason } : {}),
    ...(requestId ? { request_id: requestId } : {}),
  };

  return opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "POST",
    endpoint: `/api/ops/referrals/${encodeURIComponent(refereeId)}/decide`,
    body,
    fetchImpl,
  });
}
