/**
 * Shared authenticated HTTPS client for `mirasa-ops` CLI commands (§7.2).
 * Reads ops bearer token from `--token`, `MIRASA_OPS_TOKEN`, or macOS Keychain
 * and never prints token values or presigned URLs.
 */

import { resolveOpsToken } from "./login.mjs";

export function resolveOpsConnection({
  apiUrl,
  token: cliToken,
  ingressSecret = process.env.MIRASA_OPS_INGRESS_SECRET?.trim(),
  account = "default",
} = {}) {
  const baseUrl = (apiUrl || process.env.MIRASA_OPS_API_URL || "")
    .trim()
    .replace(/\/+$/, "");
  if (!baseUrl) {
    throw new Error(
      "Missing --api-url (or MIRASA_OPS_API_URL env var) for ops API request",
    );
  }

  const token = resolveOpsToken({ cliToken, account });
  if (!token) {
    throw new Error(
      "Missing ops token: run `mirasa-ops login`, pass --token, or set MIRASA_OPS_TOKEN",
    );
  }

  const headers = {
    Authorization: `Bearer ${token}`,
    ...(ingressSecret ? { "X-Mirasa-Ops-Ingress": ingressSecret } : {}),
  };

  return { baseUrl, token, ingressSecret, headers };
}

export async function opsApiRequest({
  apiUrl,
  token,
  ingressSecret,
  account = "default",
  method = "GET",
  endpoint,
  body,
  fetchImpl = fetch,
}) {
  const conn = resolveOpsConnection({ apiUrl, token, ingressSecret, account });
  const headers = { ...conn.headers };
  let serializedBody;
  if (body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(body);
  }

  const res = await fetchImpl(`${conn.baseUrl}${endpoint}`, {
    method,
    headers,
    ...(serializedBody !== undefined ? { body: serializedBody } : {}),
  });

  const text = await res.text();
  let parsed = null;
  if (text.trim().length > 0) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = { raw: text };
    }
  }

  if (!res.ok) {
    const detail =
      parsed && typeof parsed === "object" ? JSON.stringify(parsed) : text;
    const err = new Error(
      `${method} ${endpoint} failed with HTTP ${res.status}: ${detail}`,
    );
    err.status = res.status;
    err.body = parsed;
    throw err;
  }

  return parsed;
}
