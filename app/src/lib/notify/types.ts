import type { Locale } from "@/lib/mira/types";

export type NotificationChannel = "atum" | "email" | "zalo";

export type OutboxStatus = "pending" | "sending" | "sent" | "failed" | "dead";

export const DEFAULT_CHANNEL_PRIORITY: readonly NotificationChannel[] = [
  "atum",
  "email",
] as const;

export const MAX_OUTBOX_ATTEMPTS = 8;
export const DEFAULT_LEASE_SECONDS = 60;

export interface OutboxRow {
  id: string;
  recipient_account_id: string | null;
  recipient_address: string | null;
  channel: NotificationChannel;
  template: string;
  payload: Record<string, unknown>;
  dedupe_key: string;
  status: OutboxStatus;
  attempts: number;
  next_attempt_at: Date;
  last_error: string | null;
  provider_message_id: string | null;
  claim_id: string | null;
  lease_until: Date | null;
  created_at: Date;
  sent_at: Date | null;
}

export interface NotifyEnqueueInput {
  recipientAccountId?: string | null;
  recipientAddress?: string | null;
  channel?: NotificationChannel;
  template: string;
  payload: Record<string, unknown>;
  dedupeKey: string;
  nextAttemptAt?: Date;
}

export interface NotifyEnqueueResult {
  id: string | null;
  enqueued: boolean;
}

export interface ResolvedNotificationContext {
  outboxId: string;
  dedupeKey: string;
  template: string;
  locale: Locale;
  recipientAccountId: string | null;
  recipientEmail: string | null;
  recipientAtumChatId: number | null;
  vars: Record<string, string | number>;
  ctaUrl?: string;
}

export type ChannelDeliveryResult =
  | {
      status: "sent";
      channel: NotificationChannel;
      providerMessageId?: string;
    }
  | {
      status: "not_configured" | "not_linked";
      channel: NotificationChannel;
    }
  | {
      status: "failed";
      channel: NotificationChannel;
      error: string;
      retryable: boolean;
    };

export interface NotificationChannelAdapter {
  readonly channel: NotificationChannel;
  deliver(context: ResolvedNotificationContext): Promise<ChannelDeliveryResult>;
}

export interface NotificationContextResolver {
  resolve(row: OutboxRow): Promise<
    | { ok: true; context: ResolvedNotificationContext }
    | { ok: false; reason: string; retryable: boolean }
  >;
}

export interface OutboxStore {
  enqueue(input: NotifyEnqueueInput): Promise<NotifyEnqueueResult>;
  claimDue(input: {
    limit: number;
    claimId: string;
    leaseUntil: Date;
    now: Date;
  }): Promise<OutboxRow[]>;
  markSent(input: {
    id: string;
    claimId: string;
    channel: NotificationChannel;
    providerMessageId?: string;
    now: Date;
  }): Promise<boolean>;
  markFailed(input: {
    id: string;
    claimId: string;
    error: string;
    nextAttemptAt: Date | null;
    dead: boolean;
  }): Promise<boolean>;
}

export interface NotifyPort {
  enqueue(input: NotifyEnqueueInput): Promise<NotifyEnqueueResult>;
  dispatch(
    context: ResolvedNotificationContext,
  ): Promise<
    | {
        ok: true;
        channel: NotificationChannel;
        providerMessageId?: string;
        attemptedChannels: NotificationChannel[];
      }
    | {
        ok: false;
        error: string;
        retryable: boolean;
        attemptedChannels: NotificationChannel[];
      }
  >;
}
