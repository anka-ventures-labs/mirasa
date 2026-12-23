import { buildPublicTourKey, buildPublicTourPrefix, getStorageDriver, resolveStorageConfig, type StoragePort } from "@/lib/storage";
import { hashReplyToken, DEFAULT_REPLY_TOKEN_TTL_MS } from "@/lib/questions/reply-token";
import { saveReplyTokenHash } from "@/lib/questions/reply-token-ops";
import { createHmac, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import { resolveAppOrigin, resolveBetterAuthSecret } from "@/lib/auth/better-auth";
import { getPool, withTransaction, type DbRole } from "@/lib/db/pool";
import type { Locale } from "@/lib/mira/types";
import { createAtumChannelAdapter } from "./atum-channel";
import { createEmailChannelAdapter } from "./email-channel";
import {
  DEFAULT_CHANNEL_PRIORITY,
  DEFAULT_LEASE_SECONDS,
  MAX_OUTBOX_ATTEMPTS,
  type NotificationChannel,
  type NotificationChannelAdapter,
  type NotificationContextResolver,
  type NotifyEnqueueInput,
  type NotifyEnqueueResult,
  type NotifyPort,
  type OutboxRow,
  type OutboxStore,
  type ResolvedNotificationContext,
} from "./types";

/**
 * Exponential retry backoff in seconds: 30s, 60s, 120s, 240s, 480s, 960s, 1920s, capped at 3600s.
 */
export function computeRetryBackoffSeconds(attempts: number): number {
  const exp = Math.max(0, attempts - 1);
  return Math.min(30 * Math.pow(2, exp), 3600);
}

/**
 * Insert an outbox row inside an existing SQL transaction (`ON CONFLICT (dedupe_key) DO NOTHING`).
 */
export async function enqueueOutboxRowWithClient(
  client: PoolClient,
  input: NotifyEnqueueInput,
): Promise<NotifyEnqueueResult> {
  const channel: NotificationChannel = input.channel ?? "email";
  const nextAttemptAt = input.nextAttemptAt ?? new Date();
  const res = await client.query<{ id: string }>(
    `INSERT INTO public.notification_outbox
      (recipient_account_id, recipient_address, channel, template, payload, dedupe_key, status, next_attempt_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', $7)
     ON CONFLICT (dedupe_key) DO NOTHING
     RETURNING id`,
    [
      input.recipientAccountId ?? null,
      input.recipientAddress ?? null,
      channel,
      input.template,
      JSON.stringify(input.payload),
      input.dedupeKey,
      nextAttemptAt.toISOString(),
    ],
  );
  const id = res.rows[0]?.id ?? null;
  return { id, enqueued: id !== null };
}

/**
 * PostgreSQL-backed outbox store using short `FOR UPDATE SKIP LOCKED` claim transactions
 * and `claim_id`-fenced completion updates (§3.4.9).
 */
export function createPgOutboxStore(role: DbRole = "ops"): OutboxStore {
  return {
    async enqueue(input: NotifyEnqueueInput): Promise<NotifyEnqueueResult> {
      return withTransaction(
        (client) => enqueueOutboxRowWithClient(client, input),
        role,
      );
    },

    async claimDue({ limit, claimId, leaseUntil, now }): Promise<OutboxRow[]> {
      return withTransaction(async (client) => {
        const res = await client.query<OutboxRow>(
          `WITH due AS (
             SELECT id
               FROM public.notification_outbox
              WHERE (status IN ('pending', 'failed') AND next_attempt_at <= $1)
                 OR (status = 'sending' AND lease_until <= $1)
              ORDER BY next_attempt_at ASC, created_at ASC
              LIMIT $2
              FOR UPDATE SKIP LOCKED
           )
           UPDATE public.notification_outbox AS o
              SET status = 'sending',
                  claim_id = $3,
                  lease_until = $4,
                  attempts = o.attempts + 1
             FROM due
            WHERE o.id = due.id
           RETURNING o.*`,
          [now.toISOString(), limit, claimId, leaseUntil.toISOString()],
        );
        return res.rows;
      }, role);
    },

    async markSent({ id, claimId, channel, providerMessageId, now }): Promise<boolean> {
      const pool = getPool(role);
      if (!pool) return false;
      const res = await pool.query(
        `UPDATE public.notification_outbox
            SET status = 'sent',
                channel = $3,
                provider_message_id = $4,
                sent_at = $5,
                claim_id = NULL,
                lease_until = NULL,
                last_error = NULL
          WHERE id = $1
            AND claim_id = $2
            AND status = 'sending'`,
        [id, claimId, channel, providerMessageId ?? null, now.toISOString()],
      );
      return (res.rowCount ?? 0) > 0;
    },

    async markFailed({ id, claimId, error, nextAttemptAt, dead }): Promise<boolean> {
      const pool = getPool(role);
      if (!pool) return false;
      const nextStatus = dead ? "dead" : "failed";
      const res = await pool.query(
        `UPDATE public.notification_outbox
            SET status = $3,
                last_error = $4,
                next_attempt_at = COALESCE($5, next_attempt_at),
                claim_id = NULL,
                lease_until = NULL
          WHERE id = $1
            AND claim_id = $2
            AND status = 'sending'`,
        [
          id,
          claimId,
          nextStatus,
          error.slice(0, 500),
          nextAttemptAt ? nextAttemptAt.toISOString() : null,
        ],
      );
      return (res.rowCount ?? 0) > 0;
    },
  };
}

/**
 * In-memory outbox store mirroring PostgreSQL unique dedupe_key, lease expiry,
 * and claim_id fencing strictly for offline unit tests.
 */
export function createInMemoryOutboxStore(): OutboxStore & {
  rows: OutboxRow[];
  findByDedupeKey(dedupeKey: string): OutboxRow | undefined;
} {
  const rows: OutboxRow[] = [];

  return {
    rows,

    findByDedupeKey(dedupeKey: string): OutboxRow | undefined {
      return rows.find((r) => r.dedupe_key === dedupeKey);
    },

    async enqueue(input: NotifyEnqueueInput): Promise<NotifyEnqueueResult> {
      if (rows.some((r) => r.dedupe_key === input.dedupeKey)) {
        return { id: null, enqueued: false };
      }
      const id = randomUUID();
      rows.push({
        id,
        recipient_account_id: input.recipientAccountId ?? null,
        recipient_address: input.recipientAddress ?? null,
        channel: input.channel ?? "email",
        template: input.template,
        payload: { ...input.payload },
        dedupe_key: input.dedupeKey,
        status: "pending",
        attempts: 0,
        next_attempt_at: input.nextAttemptAt ?? new Date(),
        last_error: null,
        provider_message_id: null,
        claim_id: null,
        lease_until: null,
        created_at: new Date(),
        sent_at: null,
      });
      return { id, enqueued: true };
    },

    async claimDue({ limit, claimId, leaseUntil, now }): Promise<OutboxRow[]> {
      const due = rows
        .filter(
          (r) =>
            ((r.status === "pending" || r.status === "failed") &&
              r.next_attempt_at.getTime() <= now.getTime()) ||
            (r.status === "sending" &&
              r.lease_until !== null &&
              r.lease_until.getTime() <= now.getTime()),
        )
        .sort(
          (a, b) =>
            a.next_attempt_at.getTime() - b.next_attempt_at.getTime() ||
            a.created_at.getTime() - b.created_at.getTime(),
        )
        .slice(0, limit);

      const claimed: OutboxRow[] = [];
      for (const row of due) {
        row.status = "sending";
        row.claim_id = claimId;
        row.lease_until = leaseUntil;
        row.attempts += 1;
        claimed.push({ ...row, payload: { ...row.payload } });
      }
      return claimed;
    },

    async markSent({ id, claimId, channel, providerMessageId, now }): Promise<boolean> {
      const row = rows.find(
        (r) => r.id === id && r.claim_id === claimId && r.status === "sending",
      );
      if (!row) return false;
      row.status = "sent";
      row.channel = channel;
      row.provider_message_id = providerMessageId ?? null;
      row.sent_at = now;
      row.claim_id = null;
      row.lease_until = null;
      row.last_error = null;
      return true;
    },

    async markFailed({ id, claimId, error, nextAttemptAt, dead }): Promise<boolean> {
      const row = rows.find(
        (r) => r.id === id && r.claim_id === claimId && r.status === "sending",
      );
      if (!row) return false;
      row.status = dead ? "dead" : "failed";
      row.last_error = error.slice(0, 500);
      if (nextAttemptAt) {
        row.next_attempt_at = nextAttemptAt;
      }
      row.claim_id = null;
      row.lease_until = null;
      return true;
    },
  };
}

/**
 * Create the pluggable `NotifyPort` (§5.3.4, §8.6).
 * Walks channels in priority order (`atum` first, falling back to `email`).
 */
export function createNotifyPort(options: {
  store: OutboxStore;
  channels?: readonly NotificationChannelAdapter[];
  priorityOrder?: readonly NotificationChannel[];
}): NotifyPort {
  const adapters = new Map<NotificationChannel, NotificationChannelAdapter>();
  const defaultAdapters: NotificationChannelAdapter[] = [
    createAtumChannelAdapter(),
    createEmailChannelAdapter(),
  ];
  for (const adapter of options.channels ?? defaultAdapters) {
    adapters.set(adapter.channel, adapter);
  }
  const order = options.priorityOrder ?? DEFAULT_CHANNEL_PRIORITY;

  return {
    enqueue(input: NotifyEnqueueInput): Promise<NotifyEnqueueResult> {
      return options.store.enqueue(input);
    },

    async dispatch(context: ResolvedNotificationContext) {
      const attemptedChannels: NotificationChannel[] = [];
      let lastError = "no_configured_channel";
      let lastRetryable = true;

      for (const channel of order) {
        const adapter = adapters.get(channel);
        if (!adapter) continue;
        attemptedChannels.push(channel);

        const result = await adapter.deliver(context);
        if (result.status === "sent") {
          return {
            ok: true,
            channel: result.channel,
            providerMessageId: result.providerMessageId,
            attemptedChannels,
          };
        }

        if (result.status === "not_configured" || result.status === "not_linked") {
          // Expected Day-1 fallthrough (e.g., Atum -> Email)
          continue;
        }

        if (result.status === "failed") {
          lastError = result.error;
          lastRetryable = result.retryable;
        }
        // On transient/permanent channel failure, try next fallback channel if any
      }

      return {
        ok: false,
        error: lastError,
        retryable: lastRetryable,
        attemptedChannels,
      };
    },
  };
}

/**
 * Default PostgreSQL context resolver: re-reads fresh recipient email, listing title,
 * and question/answer text from DB using ONLY IDs stored in `notification_outbox.payload` (§3.4.9).
 */
export function createPgNotificationContextResolver(
  role: DbRole = "ops",
): NotificationContextResolver {
  return {
    async resolve(row: OutboxRow) {
      const pool = getPool(role);
      if (!pool) {
        return { ok: false, reason: "db_not_configured", retryable: true };
      }

      const appOrigin = resolveAppOrigin();
      const payload = row.payload;
      const locale: Locale = payload.locale === "en" ? "en" : "vi";

      let recipientEmail: string | null = row.recipient_address;
      if (!recipientEmail && row.recipient_account_id) {
        const accRes = await pool.query<{ email: string | null; status: string }>(
          `SELECT email::text AS email, status
             FROM public.accounts
            WHERE id = $1
            LIMIT 1`,
          [row.recipient_account_id],
        );
        const acc = accRes.rows[0];
        if (!acc || acc.status === "suspended") {
          return { ok: false, reason: "recipient_inactive", retryable: false };
        }
        recipientEmail = acc.email;
      }

      const listingId =
        typeof payload.listing_id === "string" ? payload.listing_id : null;
      let listingTitle =
        typeof payload.title === "string" ? payload.title : "Mirasa";
      let listingSlug =
        typeof payload.listing_slug === "string" ? payload.listing_slug : null;

      if (listingId) {
        // A visitor's old question must never reveal a replacement unlisted address
        // or a private title. Only link back to the still-reachable original page.
        const asker = row.template === "asker_answer" || row.template === "asker_answer_notification";
        const listRes = await pool.query<{ title: string; slug: string }>(
          asker
            ? `SELECT title, slug FROM public.public_listings_view WHERE id = $1 AND slug = $2 AND NOT noindex`
            : `SELECT title, slug FROM public.listings WHERE id = $1 LIMIT 1`,
          asker ? [listingId, listingSlug] : [listingId],
        );
        if (asker) listingSlug = null;
        if (listRes.rows[0]) {
          listingTitle = listRes.rows[0].title ?? "Mirasa";
          listingSlug = listRes.rows[0].slug;
        }
      }

      const vars: Record<string, string | number> = {
        title: listingTitle,
      };
      let ctaUrl = listingSlug ? `${appOrigin}/p/${listingSlug}` : appOrigin;

      if (
        row.template === "owner_first_question" ||
        row.template === "owner_question_digest" ||
        row.template === "asker_answer" ||
        row.template === "asker_answer_notification"
      ) {
        if (row.template === "owner_question_digest") {
          if (!listingId || !row.recipient_account_id || row.recipient_address || !(await pool.query(
            "SELECT 1 FROM public.listing_contacts_v WHERE listing_id = $1 AND account_id = $2",
            [listingId, row.recipient_account_id],
          )).rowCount) return { ok: false, reason: "stale_owner_notice", retryable: false };
        }
        const questionId =
          typeof payload.question_id === "string" ? payload.question_id : null;
        if (questionId) {
          const qRes = await pool.query<{
            question_text: string;
            answer_text: string | null;
            status: string;
          }>(
            `SELECT q.question_text, q.answer_text, q.status
               FROM public.listing_questions q
              WHERE q.id = $1 AND q.listing_id = $2 AND public.question_current(q.first_asked_at)
                AND ($3::boolean OR EXISTS (
                  SELECT 1 FROM public.question_askers a
                   WHERE a.question_id = q.id AND a.asker_key = $4
                     AND public.question_current(a.asked_at)
                     AND CASE WHEN $5::text IS NOT NULL
                       THEN a.notify_consented_at IS NOT NULL AND a.notify_email::text = $5
                       ELSE a.account_id = $6 AND a.conversation_id IS NOT NULL END))
              LIMIT 1`,
            [questionId, listingId, row.template.startsWith("owner_"), payload.asker_key, row.recipient_address, row.recipient_account_id],
          );
          const q = qRes.rows[0];
          if (!q) return { ok: false, reason: "stale_question_notice", retryable: false };
          vars.question = q.question_text;
          if (q.answer_text) vars.answer = q.answer_text;
        } else if (row.template !== "owner_question_digest") {
          return { ok: false, reason: "invalid_question_notice", retryable: false };
        }
        if (typeof payload.count === "number") {
          vars.count = payload.count;
        }
        if (row.template.startsWith("owner_") && typeof payload.cta_path === "string" && payload.cta_path.startsWith("/")) {
          ctaUrl = `${appOrigin}${payload.cta_path}`;
        }
      }

      if (row.template === "ops_alert" || row.template === "ops_job_submitted") {
        recipientEmail ||= process.env.OPERATOR_ALERT_EMAIL?.trim() ?? null;
        vars.detail = row.template === "ops_alert"
          ? `${payload.scope} · ${payload.budget_date} · ${payload.utilization_pct}%`
          : String(payload.job_id);
      }
      if (row.template.startsWith("job_")) {
        vars.note = vars.reason = typeof payload.note === "string" ? payload.note : "";
        if (!listingSlug) ctaUrl = `${appOrigin}/account`;
      }

      if (row.template === "owner_new_lead" || row.template === "owner_first_question") {
        const lead = row.template === "owner_new_lead";
        const id = lead ? payload.lead_id : payload.question_id;
        if (!listingId || typeof id !== "string" || !row.recipient_account_id || row.recipient_address) {
          return { ok: false, retryable: false, reason: "invalid_owner_notice" };
        }
        // Only somebody who still works this offer is told: its lister, or a delegate.
        const target = await pool.query(
          `SELECT 1 FROM public.listing_contacts_v c
             JOIN ${lead ? "public.leads" : "public.listing_questions"} item ON item.listing_id = c.listing_id
            WHERE item.id = $1 AND c.listing_id = $2 AND c.account_id = $3
              ${lead ? "AND item.retain_until > clock_timestamp()" : "AND item.status IN ('open','sent') AND public.question_current(item.first_asked_at)"}`,
          [id, listingId, row.recipient_account_id],
        );
        if (!target.rowCount) return { ok: false, retryable: false, reason: "stale_owner_notice" };
        if (lead) {
          ctaUrl = `${appOrigin}/account/leads/${id}?lang=${locale}`;
        } else {
          // The provider deduplicates retries by outbox key, so a retry must send the same
          // URL. It identifies the question; opening it still takes a sign-in (OD-E6).
          const rawToken = createHmac("sha256", resolveBetterAuthSecret())
            .update(`owner-reply/v1:${row.id}:${row.recipient_account_id}:${id}`).digest("base64url");
          const now = new Date();
          await saveReplyTokenHash({
            tokenHash: hashReplyToken(rawToken), questionId: id, listingId, ownerAccountId: row.recipient_account_id,
            createdAt: now, expiresAt: new Date(now.getTime() + DEFAULT_REPLY_TOKEN_TTL_MS), usedAt: null,
          });
          ctaUrl = `${appOrigin}/reply/${rawToken}?lang=${locale}`;
        }
      }

      return {
        ok: true,
        context: {
          outboxId: row.id,
          dedupeKey: row.dedupe_key,
          template: row.template,
          locale,
          recipientAccountId: row.recipient_account_id,
          recipientEmail,
          recipientAtumChatId: null,
          vars,
          ctaUrl,
        },
      };
    },
  };
}

/**
 * Delete the public objects of explicitly withdrawn bundles. `bundle_purge_targets` leaves
 * out every bundle that is not tombstoned, is still referenced, or shares its prefix with
 * one that is, so a shared twin survives whatever the caller asks for. Safe to repeat.
 */
export async function purgeWithdrawnBundles(
  pool: Pool,
  bundleIds: unknown,
  storage: StoragePort,
  bucket: string,
): Promise<{ deleted: number; errors: string[] }> {
  const targets = await pool.query<{
    property_id: string;
    content_sha256: string;
    storage_prefix: string;
    manifest: { files?: { path: string }[] } | null;
  }>(
    `SELECT property_id, content_sha256, storage_prefix, manifest
       FROM public.bundle_purge_targets($1::uuid[])`,
    [Array.isArray(bundleIds) ? bundleIds : []],
  );
  let deleted = 0;
  const errors: string[] = [];
  for (const target of targets.rows) {
    const prefix = buildPublicTourPrefix(target.property_id, target.content_sha256);
    if (target.storage_prefix !== prefix) {
      errors.push(`${target.storage_prefix}: unexpected prefix`);
      continue;
    }
    const keys = (target.manifest?.files ?? []).map((file) =>
      buildPublicTourKey(target.property_id, target.content_sha256, file.path),
    );
    for (const key of [...keys, `${prefix}bundle.json`]) {
      try {
        await storage.deleteObject({ bucket, key });
        deleted += 1;
      } catch (err) {
        errors.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }
  return { deleted, errors };
}

export interface ProcessOutboxResult {
  claimed: number;
  sent: number;
  failed: number;
  dead: number;
  skippedByFence: number;
}

/**
 * Claim and dispatch one batch of due outbox rows.
 * - Short claim transaction (`FOR UPDATE SKIP LOCKED`)
 * - Network delivery strictly outside DB locks
 * - Fenced completion by `claim_id` (crash-safe & idempotent)
 */
export async function processOutboxBatch(options: {
  store: OutboxStore;
  notifyPort: NotifyPort;
  resolver: NotificationContextResolver;
  batchSize?: number;
  leaseSeconds?: number;
  maxAttempts?: number;
  now?: () => Date;
  claimId?: string;
  storage?: StoragePort;
}): Promise<ProcessOutboxResult> {
  const nowFn = options.now ?? (() => new Date());
  const claimNow = nowFn();
  const claimId = options.claimId ?? randomUUID();
  const leaseSeconds = options.leaseSeconds ?? DEFAULT_LEASE_SECONDS;
  const maxAttempts = options.maxAttempts ?? MAX_OUTBOX_ATTEMPTS;
  const leaseUntil = new Date(claimNow.getTime() + leaseSeconds * 1000);

  const claimedRows = await options.store.claimDue({
    limit: options.batchSize ?? 20,
    claimId,
    leaseUntil,
    now: claimNow,
  });

  const summary: ProcessOutboxResult = {
    claimed: claimedRows.length,
    sent: 0,
    failed: 0,
    dead: 0,
    skippedByFence: 0,
  };

  for (const row of claimedRows) {
    // Object purge is a durable storage task, never an email. The payload only names
    // bundles; the database decides on every attempt which of them may be deleted. Rows
    // queued before E1 (`ops_listing_object_purge`) get the same check.
    if (row.template === "ops_property_object_purge" || row.template === "ops_listing_object_purge") {
      try {
        const pool = getPool("ops");
        if (!pool) throw new Error("db_not_configured");
        const purge = await purgeWithdrawnBundles(
          pool,
          row.payload.withdrawn_bundle_ids,
          options.storage ?? getStorageDriver(),
          resolveStorageConfig().publicBucket,
        );
        if (purge.errors.length > 0) throw new Error("object_purge_failed");
        if (await options.store.markSent({ id: row.id, claimId, channel: row.channel, now: nowFn() })) summary.sent++;
        else summary.skippedByFence++;
      } catch {
        const dead = row.attempts >= maxAttempts;
        const updated = await options.store.markFailed({ id: row.id, claimId, error: "object_purge_failed", dead,
          nextAttemptAt: dead ? null : new Date(+nowFn() + computeRetryBackoffSeconds(row.attempts) * 1000) });
        if (!updated) summary.skippedByFence++;
        else if (dead) summary.dead++;
        else summary.failed++;
      }
      continue;
    }
    const resolved = await options.resolver.resolve(row).catch(() => ({
      ok: false as const, reason: "notification_context_failed", retryable: true,
    }));
    if (!resolved.ok) {
      const dead = !resolved.retryable || row.attempts >= maxAttempts;
      const nextAttemptAt = dead
        ? null
        : new Date(
            nowFn().getTime() + computeRetryBackoffSeconds(row.attempts) * 1000,
          );
      const updated = await options.store.markFailed({
        id: row.id,
        claimId,
        error: resolved.reason,
        nextAttemptAt,
        dead,
      });
      if (!updated) {
        summary.skippedByFence += 1;
      } else if (dead) {
        summary.dead += 1;
      } else {
        summary.failed += 1;
      }
      continue;
    }

    const dispatchRes = await options.notifyPort.dispatch(resolved.context).catch(() => ({
      ok: false as const, error: "notification_dispatch_failed", retryable: true,
    }));
    if (dispatchRes.ok) {
      const updated = await options.store.markSent({
        id: row.id,
        claimId,
        channel: dispatchRes.channel,
        providerMessageId: dispatchRes.providerMessageId,
        now: nowFn(),
      });
      if (!updated) {
        summary.skippedByFence += 1;
      } else {
        summary.sent += 1;
      }
    } else {
      const dead = !dispatchRes.retryable || row.attempts >= maxAttempts;
      const nextAttemptAt = dead
        ? null
        : new Date(
            nowFn().getTime() + computeRetryBackoffSeconds(row.attempts) * 1000,
          );
      const updated = await options.store.markFailed({
        id: row.id,
        claimId,
        error: dispatchRes.error,
        nextAttemptAt,
        dead,
      });
      if (!updated) {
        summary.skippedByFence += 1;
      } else if (dead) {
        summary.dead += 1;
      } else {
        summary.failed += 1;
      }
    }
  }

  return summary;
}
