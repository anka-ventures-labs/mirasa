import { afterEach, describe, expect, it } from "vitest";
import {
  checkRateLimit,
  computeRateLimitKeyHash,
  createInMemoryRateLimitExecutor,
  RATE_LIMIT_RULES,
  resolveRateLimitHmacSecret,
} from "@/lib/ratelimit";

const ORIGINAL_ENV = { ...process.env };

describe("HMAC-keyed fixed-window rate limiter (§3.1, §6.3)", () => {
  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  it("produces deterministic 32-byte HMAC hashes and never leaks raw identifiers", () => {
    const secret = "unit-test-hmac-secret-0123456789abcdef";
    const h1 = computeRateLimitKeyHash("otp_send", "Owner@Example.com", secret);
    const h2 = computeRateLimitKeyHash("otp_send", "  owner@example.com ", secret);
    const hOtherBucket = computeRateLimitKeyHash(
      "otp_send_daily",
      "owner@example.com",
      secret,
    );

    expect(h1).toBeInstanceOf(Buffer);
    expect(h1.length).toBe(32);
    expect(h1.equals(h2)).toBe(true);
    expect(h1.equals(hOtherBucket)).toBe(false);
    expect(h1.toString("utf8")).not.toContain("owner@example.com");
  });

  it("refuses missing RATE_LIMIT_HMAC_SECRET in production", () => {
    process.env.MIRASA_ENV = "production";
    delete process.env.RATE_LIMIT_HMAC_SECRET;
    expect(() => resolveRateLimitHmacSecret()).toThrow(/RATE_LIMIT_HMAC_SECRET/);
  });

  it("enforces §6.3 fixed-window limits and resets cleanly on window rollover", async () => {
    let nowMs = 1_700_000_000_000;
    const executor = createInMemoryRateLimitExecutor(() => nowMs);
    const secret = "unit-test-hmac-secret-0123456789abcdef";

    // otp_send allows 3 requests per 15 minutes
    for (let i = 0; i < 3; i += 1) {
      const res = await checkRateLimit({
        rule: RATE_LIMIT_RULES.otp_send,
        identifier: "owner@example.com",
        secret,
        executor,
      });
      expect(res.allowed).toBe(true);
    }

    const blocked = await checkRateLimit({
      rule: RATE_LIMIT_RULES.otp_send,
      identifier: "owner@example.com",
      secret,
      executor,
    });
    expect(blocked.allowed).toBe(false);

    // Advance past 15-minute window
    nowMs += 15 * 60 * 1000 + 1000;
    const afterWindow = await checkRateLimit({
      rule: RATE_LIMIT_RULES.otp_send,
      identifier: "owner@example.com",
      secret,
      executor,
    });
    expect(afterWindow.allowed).toBe(true);
  });
});
