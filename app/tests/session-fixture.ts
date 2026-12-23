/** Real sessions and the two-step publish, for tests that seed accounts straight into PostgreSQL. */
import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { OwnerReplyInput, OwnerReplyResult, QuestionStore } from "@/lib/questions/service";

/** A valid `ba_session.token` for a verified account, creating its Better Auth user if needed. */
export async function seedSession(superPool: Pool, accountId: string): Promise<string> {
  const token = randomBytes(24).toString("base64url");
  await superPool.query(
    `WITH u AS (
       INSERT INTO public.ba_user (id, name, email, email_verified)
       SELECT COALESCE(a.auth_user_id, 'u-' || a.id), 'Test', a.id || '@session.test', true FROM public.accounts a WHERE a.id = $1
       ON CONFLICT (id) DO UPDATE SET email_verified = true RETURNING id
     ), a AS (
       UPDATE public.accounts SET auth_user_id = u.id FROM u WHERE accounts.id = $1 AND accounts.auth_user_id IS NULL
     )
     INSERT INTO public.ba_session (id, token, user_id, expires_at) SELECT $2, $3, u.id, now() + interval '1 day' FROM u`,
    [accountId, randomUUID(), token],
  );
  return token;
}

/** Answer from a reply link. Publishing previews first and sends the digest back, as the form does. */
export async function answerByLink(
  store: QuestionStore,
  input: Pick<OwnerReplyInput, "sessionToken" | "expectedDossierVersion"> & { rawToken: string } & Partial<OwnerReplyInput>,
): Promise<OwnerReplyResult> {
  const view = await store.getReplyView(input.sessionToken, input.rawToken, input.now);
  const full: OwnerReplyInput = {
    action: "reply", answerText: null, promote: false, factState: "confirmed", factValue: undefined, factNoteVi: null, factNoteEn: null,
    expectedFactId: view?.currentFactId ?? null, confirmation: null, idempotencyKey: randomUUID(), now: new Date(), ...input,
  };
  const first = await store.submitOwnerReply(full);
  return first.ok && first.action === "preview"
    ? store.submitOwnerReply({ ...full, confirmation: first.confirmation })
    : first;
}
