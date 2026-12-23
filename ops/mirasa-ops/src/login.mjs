/**
 * `mirasa-ops login`: stores and retrieves ops bearer tokens via macOS Keychain
 * (`security` CLI) with clean environment-variable fallback (`MIRASA_OPS_TOKEN`) for CI.
 * Never prints raw token secrets to stdout/stderr.
 */

import { execFileSync } from "node:child_process";
import readline from "node:readline";

const KEYCHAIN_SERVICE = "mirasa-ops";
const DEFAULT_ACCOUNT = "default";

export function storeOpsTokenInKeychain(token, account = DEFAULT_ACCOUNT) {
  const trimmed = String(token ?? "").trim();
  if (!trimmed) {
    throw new Error("Ops token cannot be empty");
  }
  if (process.platform !== "darwin") {
    throw new Error(
      "macOS Keychain is only available on macOS; set MIRASA_OPS_TOKEN in CI/Linux environments.",
    );
  }

  execFileSync(
    "security",
    [
      "add-generic-password",
      "-U",
      "-s",
      KEYCHAIN_SERVICE,
      "-a",
      account,
      "-w",
      trimmed,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
}

export function readOpsTokenFromKeychain(account = DEFAULT_ACCOUNT) {
  if (process.platform !== "darwin") {
    return null;
  }
  try {
    const out = execFileSync(
      "security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", account, "-w"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    ).trim();
    return out.length > 0 ? out : null;
  } catch {
    return null;
  }
}

export function resolveOpsToken({ cliToken, account = DEFAULT_ACCOUNT } = {}) {
  if (cliToken && cliToken.trim().length > 0) {
    return cliToken.trim();
  }
  const envToken = process.env.MIRASA_OPS_TOKEN?.trim();
  if (envToken) {
    return envToken;
  }
  return readOpsTokenFromKeychain(account);
}

export async function promptTokenFromStdin() {
  if (process.stdin.isTTY) {
    process.stderr.write("Enter Mirasa ops bearer token: ");
  }
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stderr,
    terminal: false,
  });
  return new Promise((resolve) => {
    rl.once("line", (line) => {
      rl.close();
      resolve(line.trim());
    });
    rl.once("close", () => resolve(""));
  });
}
