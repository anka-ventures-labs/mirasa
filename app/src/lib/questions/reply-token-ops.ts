/** Stores reply link digests for the delivery worker (mirasa_ops). Never import this from a public route or page. */
import { requirePool } from "@/lib/db/pool";
import type { ReplyTokenRecord } from "./reply-token";

export async function saveReplyTokenHash(record: ReplyTokenRecord): Promise<void> {
  await requirePool("ops").query(
    `INSERT INTO public.question_reply_tokens
      (token_hash, question_id, listing_id, owner_account_id, expires_at, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (token_hash) DO NOTHING`,
    [record.tokenHash, record.questionId, record.listingId, record.ownerAccountId, record.expiresAt, record.createdAt],
  );
}
