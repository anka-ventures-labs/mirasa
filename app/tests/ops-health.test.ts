import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GET as getPublicHealth } from "@/app/api/health/route";
import {
  OPS_INGRESS_HEADER,
  requireCronSecret,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import { handleOpsHealthGet } from "@/lib/ops/health";
import { sha256Buffer } from "@/lib/security/verify";

const TEST_INGRESS_SECRET = "test-ops-ingress-secret-0123456789abcdef";
const TEST_RAW_TOKEN = "mirasa-ops-token-secret-0123456789abcdef";
const TEST_TOKEN_HASH = sha256Buffer(TEST_RAW_TOKEN);
const TEST_CRON_SECRET = "test-cron-secret-0123456789abcdef";

const ORIGINAL_ENV = { ...process.env };

describe("Health & private ops dual-gate split", () => {
  beforeEach(() => {
    delete process.env.DATABASE_URL;
    delete process.env.OPS_DATABASE_URL;
    process.env.OPS_INGRESS_SECRET = TEST_INGRESS_SECRET;
    process.env.CRON_SECRET = TEST_CRON_SECRET;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  const mockLookup: OpsTokenLookup = async (hash) => {
    if (hash.equals(TEST_TOKEN_HASH)) {
      return {
        id: "00000000-0000-4000-8000-000000000001",
        name: "operator-cli",
        capabilities: ["ops.health.read", "ops.queue.read"],
      };
    }
    return null;
  };

  it("public /api/health returns 200 JSON without leaking secrets", async () => {
    const res = await getPublicHealth();
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");
    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.service).toBe("mirasa");
    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(TEST_INGRESS_SECRET);
    expect(serialized).not.toContain(TEST_CRON_SECRET);
  });

  it("/api/ops/health returns 404 when private ingress header is missing", async () => {
    const req = new Request("https://mirasa.atumplatform.com/api/ops/health", {
      headers: {
        Authorization: `Bearer ${TEST_RAW_TOKEN}`,
      },
    });
    const res = await handleOpsHealthGet(req, { lookupToken: mockLookup });
    expect(res.status).toBe(404);
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  it("/api/ops/health returns 404 when private ingress header is wrong", async () => {
    const req = new Request("https://mirasa.atumplatform.com/api/ops/health", {
      headers: {
        [OPS_INGRESS_HEADER]: "wrong-ingress-secret",
        Authorization: `Bearer ${TEST_RAW_TOKEN}`,
      },
    });
    const res = await handleOpsHealthGet(req, { lookupToken: mockLookup });
    expect(res.status).toBe(404);
  });

  it("/api/ops/health returns 404 when OPS_INGRESS_SECRET is unset (fail closed)", async () => {
    delete process.env.OPS_INGRESS_SECRET;
    const req = new Request("https://mirasa.atumplatform.com/api/ops/health", {
      headers: {
        [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
        Authorization: `Bearer ${TEST_RAW_TOKEN}`,
      },
    });
    const res = await handleOpsHealthGet(req, { lookupToken: mockLookup });
    expect(res.status).toBe(404);
  });

  it("/api/ops/health returns 401 when ingress secret is valid but bearer token is missing or invalid", async () => {
    const noTokenReq = new Request("https://tailnet:8846/api/ops/health", {
      headers: { [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET },
    });
    const resMissing = await handleOpsHealthGet(noTokenReq, {
      lookupToken: mockLookup,
    });
    expect(resMissing.status).toBe(401);

    const badTokenReq = new Request("https://tailnet:8846/api/ops/health", {
      headers: {
        [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
        Authorization: "Bearer invalid-token",
      },
    });
    const resInvalid = await handleOpsHealthGet(badTokenReq, {
      lookupToken: mockLookup,
    });
    expect(resInvalid.status).toBe(401);
  });

  it("/api/ops/health returns 403 when token lacks required capability", async () => {
    const restrictedLookup: OpsTokenLookup = async (hash) => {
      if (hash.equals(TEST_TOKEN_HASH)) {
        return {
          id: "00000000-0000-4000-8000-000000000002",
          name: "publish-only",
          capabilities: ["ops.pilot.publish"],
        };
      }
      return null;
    };

    const req = new Request("https://tailnet:8846/api/ops/health", {
      headers: {
        [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
        Authorization: `Bearer ${TEST_RAW_TOKEN}`,
      },
    });
    const res = await handleOpsHealthGet(req, { lookupToken: restrictedLookup });
    expect(res.status).toBe(403);
  });

  it("/api/ops/health returns 200 with valid dual-gate credentials and no secret leaks", async () => {
    const req = new Request("https://tailnet:8846/api/ops/health", {
      headers: {
        [OPS_INGRESS_HEADER]: TEST_INGRESS_SECRET,
        Authorization: `Bearer ${TEST_RAW_TOKEN}`,
      },
    });
    const res = await handleOpsHealthGet(req, { lookupToken: mockLookup });
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("no-store");

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.ok).toBe(true);
    expect(body.service).toBe("mirasa-ops");
    expect(body.actor).toBe("operator-cli");

    const serialized = JSON.stringify(body);
    expect(serialized).not.toContain(TEST_INGRESS_SECRET);
    expect(serialized).not.toContain(TEST_RAW_TOKEN);
    expect(serialized).not.toContain(TEST_TOKEN_HASH.toString("hex"));
  });

  it("requireCronSecret fails closed when unconfigured or invalid and accepts valid secret", () => {
    const badReq = new Request("http://127.0.0.1:3110/api/cron/test", {
      method: "POST",
      headers: { "X-Mirasa-Cron-Secret": "wrong" },
    });
    expect(requireCronSecret(badReq).ok).toBe(false);

    const goodReq = new Request("http://127.0.0.1:3110/api/cron/test", {
      method: "POST",
      headers: { "X-Mirasa-Cron-Secret": TEST_CRON_SECRET },
    });
    expect(requireCronSecret(goodReq).ok).toBe(true);

    delete process.env.CRON_SECRET;
    const unconfRes = requireCronSecret(goodReq);
    expect(unconfRes.ok).toBe(false);
    if (!unconfRes.ok) {
      expect(unconfRes.status).toBe(503);
    }
  });
});
