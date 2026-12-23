/**
 * Reply links. A token names a question and carries no authority: `/reply/<token>` asks for
 * sign-in and PostgreSQL decides who may answer (migration 018, OD-E6). The delivery worker
 * stores the digests (`reply-token-ops.ts`).
 */
import { randomBytes } from "node:crypto";
import { sha256Hex, timingSafeEqualStrings } from "@/lib/security/verify";

export const DEFAULT_REPLY_TOKEN_TTL_MS = 14 * 24 * 60 * 60 * 1000; // 14 days

export interface ReplyTokenRecord {
  /** Strictly SHA-256 hex digest of the raw token; raw token is NEVER stored. */
  tokenHash: string;
  questionId: string;
  listingId: string;
  ownerAccountId: string;
  expiresAt: Date;
  usedAt: Date | null;
  createdAt: Date;
}

export interface ReplyTokenStore {
  saveHashedToken(record: ReplyTokenRecord): Promise<void>;
  findByTokenHash(tokenHash: string): Promise<ReplyTokenRecord | null>;
  markUsed(tokenHash: string, usedAt: Date): Promise<boolean>;
}

/**
 * Generate a 256-bit high-entropy reply token and its SHA-256 hex hash.
 */
export function generateReplyTokenPair(): {
  rawToken: string;
  tokenHash: string;
} {
  const rawToken = randomBytes(32).toString("base64url");
  const tokenHash = sha256Hex(rawToken);
  return { rawToken, tokenHash };
}

export function hashReplyToken(rawToken: string): string {
  return sha256Hex(rawToken.trim());
}

export type VerifyReplyTokenResult =
  | { ok: true; record: ReplyTokenRecord }
  | { ok: false; reason: "invalid_token" | "token_expired" | "token_used" };

/**
 * Verify a raw reply token against stored SHA-256 hashes in constant time.
 */
export async function verifyReplyToken(input: {
  rawToken: string;
  store: ReplyTokenStore;
  now?: Date;
}): Promise<VerifyReplyTokenResult> {
  const trimmed = input.rawToken.trim();
  if (trimmed.length < 16 || trimmed.length > 256) {
    return { ok: false, reason: "invalid_token" };
  }

  const candidateHash = hashReplyToken(trimmed);
  const record = await input.store.findByTokenHash(candidateHash);
  if (!record || !timingSafeEqualStrings(record.tokenHash, candidateHash)) {
    return { ok: false, reason: "invalid_token" };
  }

  const now = input.now ?? new Date();
  if (record.expiresAt.getTime() <= now.getTime()) {
    return { ok: false, reason: "token_expired" };
  }

  if (record.usedAt !== null) {
    return { ok: false, reason: "token_used" };
  }

  return { ok: true, record };
}

/**
 * In-memory reply token store strictly keyed by SHA-256 hash (never stores raw tokens).
 */
export function createInMemoryReplyTokenStore(): ReplyTokenStore & {
  recordsByHash: Map<string, ReplyTokenRecord>;
} {
  const recordsByHash = new Map<string, ReplyTokenRecord>();

  return {
    recordsByHash,

    async saveHashedToken(record: ReplyTokenRecord): Promise<void> {
      recordsByHash.set(record.tokenHash, { ...record });
    },

    async findByTokenHash(tokenHash: string): Promise<ReplyTokenRecord | null> {
      const found = recordsByHash.get(tokenHash);
      return found ? { ...found } : null;
    },

    async markUsed(tokenHash: string, usedAt: Date): Promise<boolean> {
      const found = recordsByHash.get(tokenHash);
      if (!found || found.usedAt !== null) return false;
      found.usedAt = usedAt;
      return true;
    },
  };
}
