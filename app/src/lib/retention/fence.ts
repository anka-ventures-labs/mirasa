import type { Pool } from "pg";

/** Free the one-open-draft slot without deleting anything or resetting the inactivity clock. */
export async function closeExpiredDraft(pool: Pool, accountId: string): Promise<void> {
  await pool.query(
    `UPDATE public.listing_drafts d SET status = 'abandoned'
      WHERE d.account_id = $1 AND d.status = 'open'
        AND EXISTS (SELECT 1 FROM public.expired_drafts_v e WHERE e.draft_id = d.id AND e.class = 'R3')`,
    [accountId],
  );
}

/**
 * Raised by the 021 triggers when something writes to a draft whose data is being, or has
 * been, deleted. Services check the draft status first; this covers the race.
 */
export function isRetentionFenceError(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "MR021";
}
