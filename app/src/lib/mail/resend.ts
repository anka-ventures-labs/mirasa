import { Resend } from "resend";
import { isProductionRuntime } from "@/lib/auth/better-auth";
import { sha256Hex } from "@/lib/security/verify";
import type { MailMessage, MailPort, MailSendResult } from "./types";

export interface ResendMailAdapterOptions {
  apiKey?: string;
  from?: string;
  /**
   * Optional sink used in offline/stub mode (when `RESEND_API_KEY` is unset outside production)
   * so tests and local dev can inspect delivered emails without network I/O.
   */
  stubSink?: MailMessage[];
  /**
   * Injectable Resend send function for unit tests.
   */
  sendImpl?: (payload: {
    from: string;
    to: string;
    subject: string;
    text: string;
    html: string;
    headers?: Record<string, string>;
  }) => Promise<{ data?: { id?: string } | null; error?: { message?: string } | null }>;
}

const DEFAULT_MAIL_FROM = "Mirasa <mirasa@atumplatform.com>";

export function createResendMailAdapter(
  options: ResendMailAdapterOptions = {},
): MailPort {
  const from =
    options.from?.trim() ||
    process.env.MAIL_FROM?.trim() ||
    DEFAULT_MAIL_FROM;

  return {
    async send(message: MailMessage): Promise<MailSendResult> {
      const apiKey =
        options.apiKey !== undefined
          ? options.apiKey.trim()
          : (process.env.RESEND_API_KEY?.trim() ?? "");

      if (!apiKey && !options.sendImpl) {
        if (isProductionRuntime()) {
          return {
            ok: false,
            provider: "resend",
            error: "resend_unconfigured",
            retryable: true,
          };
        }

        options.stubSink?.push(message);
        const digest = sha256Hex(
          `${message.idempotencyKey ?? ""}:${message.to}:${message.subject}`,
        ).slice(0, 16);
        return {
          ok: true,
          provider: "stub",
          providerMessageId: `stub-${digest}`,
        };
      }

      try {
        const headers = message.idempotencyKey
          ? { "Idempotency-Key": message.idempotencyKey }
          : undefined;

        const payload = {
          from,
          to: message.to,
          subject: message.subject,
          text: message.text,
          html: message.html,
          headers,
        };

        const res = options.sendImpl
          ? await options.sendImpl(payload)
          : await new Resend(apiKey).emails.send(payload);

        if (res.error) {
          return {
            ok: false,
            provider: "resend",
            error: res.error.message || "resend_send_error",
            retryable: true,
          };
        }

        return {
          ok: true,
          provider: "resend",
          providerMessageId: res.data?.id || undefined,
        };
      } catch (err) {
        return {
          ok: false,
          provider: "resend",
          error: err instanceof Error ? err.message : "resend_exception",
          retryable: true,
        };
      }
    },
  };
}
