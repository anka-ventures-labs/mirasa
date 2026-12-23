import { createResendMailAdapter } from "@/lib/mail/resend";
import { renderEmailTemplate } from "@/lib/mail/templates";
import type { MailPort } from "@/lib/mail/types";
import type {
  ChannelDeliveryResult,
  NotificationChannelAdapter,
  ResolvedNotificationContext,
} from "./types";

export function createEmailChannelAdapter(
  mailPort: MailPort = createResendMailAdapter(),
): NotificationChannelAdapter {
  return {
    channel: "email",

    async deliver(
      context: ResolvedNotificationContext,
    ): Promise<ChannelDeliveryResult> {
      if (!context.recipientEmail) {
        return {
          status: "failed",
          channel: "email",
          error: "missing_recipient_email",
          retryable: false,
        };
      }

      const rendered = renderEmailTemplate({
        template: context.template,
        locale: context.locale,
        vars: context.vars,
        ctaUrl: context.ctaUrl,
      });

      const res = await mailPort.send({
        to: context.recipientEmail,
        subject: rendered.subject,
        text: rendered.text,
        html: rendered.html,
        idempotencyKey: context.dedupeKey,
      });

      if (res.ok) {
        return {
          status: "sent",
          channel: "email",
          providerMessageId: res.providerMessageId,
        };
      }

      return {
        status: "failed",
        channel: "email",
        error: res.error || "email_send_failed",
        retryable: res.retryable ?? true,
      };
    },
  };
}
