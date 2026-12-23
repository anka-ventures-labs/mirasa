/**
 * `mirasa-ops grant <accountId> <tour_credit|chat_message> <n> --reason "..."`
 */

import { opsApiRequest } from "./http.mjs";

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function grantAccountEntitlement(
  accountId,
  kind,
  amount,
  {
    reason,
    note,
    requestId,
    apiUrl,
    token,
    ingressSecret,
    account,
    fetchImpl = fetch,
  } = {},
) {
  if (typeof accountId !== "string" || !UUID_RE.test(accountId)) {
    throw new Error(`Invalid accountId (expected UUID): ${accountId}`);
  }
  if (kind !== "tour_credit" && kind !== "chat_message") {
    throw new Error(
      `Invalid entitlement kind '${kind}': expected tour_credit or chat_message`,
    );
  }
  const amountNum = Number.parseInt(String(amount ?? ""), 10);
  if (!Number.isInteger(amountNum) || amountNum < 1) {
    throw new Error(`Invalid grant amount '${amount}': expected positive integer`);
  }
  const trimmedReason = String(reason ?? note ?? "").trim();
  if (!trimmedReason) {
    throw new Error("Missing required --reason for operator credit grant");
  }

  const body = {
    kind,
    amount: amountNum,
    reason: trimmedReason,
    ...(requestId ? { request_id: requestId } : {}),
  };

  return opsApiRequest({
    apiUrl,
    token,
    ingressSecret,
    account,
    method: "POST",
    endpoint: `/api/ops/accounts/${encodeURIComponent(accountId)}/grant`,
    body,
    fetchImpl,
  });
}
