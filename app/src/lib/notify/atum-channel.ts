import {
  createAtumBotClient,
  type AtumBotMessage,
} from "@anka-ventures/expert-atum/bot-api";
import { renderEmailTemplate } from "@/lib/mail/templates";
import type {
  ChannelDeliveryResult,
  NotificationChannelAdapter,
  ResolvedNotificationContext,
} from "./types";

export interface AtumChannelAdapterOptions {
  /**
   * Day-1 default: undefined -> returns `not_configured` so NotifyPort falls back to email.
   * Phase 3 (Slice D3): set `ATUM_BOT_TOKEN` and link recipient Atum chat IDs (§8.6).
   */
  botToken?: string;
  clientFactory?: (options: Parameters<typeof createAtumBotClient>[0]) => Pick<ReturnType<typeof createAtumBotClient>, "sendMessage">;
}

/**
 * First-priority notification channel seam for Phase 3 Atum delivery (§5.3.4, §8.6).
 *
 * On Day 1 when `ATUM_BOT_TOKEN` is unset, returns `{ status: "not_configured" }`
 * without making any network calls so the dispatcher falls through cleanly to `email`.
 */
export function createAtumChannelAdapter(
  options: AtumChannelAdapterOptions = {},
): NotificationChannelAdapter {
  return {
    channel: "atum",

    async deliver(
      context: ResolvedNotificationContext,
    ): Promise<ChannelDeliveryResult> {
      const token =
        options.botToken !== undefined
          ? options.botToken.trim()
          : (process.env.ATUM_BOT_TOKEN?.trim() ?? "");

      if (!token) {
        return { status: "not_configured", channel: "atum" };
      }

      if (
        context.recipientAtumChatId === null ||
        !Number.isInteger(context.recipientAtumChatId)
      ) {
        return { status: "not_linked", channel: "atum" };
      }

      const rendered = renderEmailTemplate({
        template: context.template,
        locale: context.locale,
        vars: context.vars,
        ctaUrl: context.ctaUrl,
      });

      const message: AtumBotMessage = {
        text: `${rendered.subject}\n\n${rendered.text}`,
        ...(context.ctaUrl
          ? {
              reply_markup: {
                inline_keyboard: [[{ text: "Open Mirasa", url: context.ctaUrl }]],
              },
            }
          : {}),
      };

      const factory = options.clientFactory ?? createAtumBotClient;
      const client = factory({ token });
      const res = await client.sendMessage(
        context.recipientAtumChatId,
        message,
        context.dedupeKey,
      );

      if (res.status === "accepted") {
        return {
          status: "sent",
          channel: "atum",
          providerMessageId: `atum:${res.value.messageId}`,
        };
      }

      if (res.status === "rejected") {
        const retryable = res.code === 429 || res.code >= 500;
        return {
          status: "failed",
          channel: "atum",
          error: `atum_rejected_${res.code}`,
          retryable,
        };
      }

      return {
        status: "failed",
        channel: "atum",
        error: "atum_unknown_error",
        retryable: true,
      };
    },
  };
}
