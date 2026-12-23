import { getLocaleCopy, interpolateCopy } from "@/lib/mira/contracts";
import { escapeHtml } from "@/lib/mira/normalize";
import type { Locale } from "@/lib/mira/types";

export type MailTemplateKey =
  | "otp_signin"
  | "owner_new_lead"
  | "owner_first_question"
  | "owner_question_digest"
  | "asker_answer_notification"
  | "job_accepted"
  | "job_needs_info"
  | "job_published"
  | "job_rejected";

export interface RenderedEmailTemplate {
  subject: string;
  text: string;
  html: string;
}

const OUTBOX_TO_COPY_TEMPLATE: Record<string, MailTemplateKey> = {
  otp_signin: "otp_signin",
  owner_new_lead: "owner_new_lead",
  owner_first_question: "owner_first_question",
  owner_question_digest: "owner_question_digest",
  asker_answer: "asker_answer_notification",
  asker_answer_notification: "asker_answer_notification",
  job_accepted: "job_accepted",
  job_needs_info: "job_needs_info",
  job_published: "job_published",
  job_rejected: "job_rejected",
  job_cancelled: "job_rejected",
};

function sanitizeCtaUrl(rawUrl: string | undefined): string | null {
  if (!rawUrl) return null;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

/**
 * Render a locked email template from `contracts/copy.json` (§3.4.8, §5.3.4).
 * Escapes all interpolated values independently for HTML and forbids raw HTML injection.
 */
export function renderEmailTemplate(input: {
  template: string;
  locale?: Locale;
  vars?: Record<string, string | number>;
  ctaUrl?: string;
}): RenderedEmailTemplate {
  const locale: Locale = input.locale === "en" ? "en" : "vi";
  const copy = getLocaleCopy(locale);
  if (input.template === "ops_alert" || input.template === "ops_job_submitted") {
    const subject = input.template === "ops_alert" ? "[Mirasa] LLM budget alert" : "[Mirasa] New tour job";
    const text = String(input.vars?.detail ?? "");
    return { subject, text, html: `<p>${escapeHtml(text)}</p>` };
  }
  const resolvedKey = OUTBOX_TO_COPY_TEMPLATE[input.template];
  const tpl = resolvedKey ? copy.emails[resolvedKey] : undefined;

  if (!tpl) {
    throw new Error(`Unknown email template: ${input.template}`);
  }

  const vars = input.vars ?? {};
  const subject = interpolateCopy(tpl.subject, vars);
  const heading = interpolateCopy(tpl.heading, vars);
  const body = interpolateCopy(tpl.body, vars);
  const ctaLabel = interpolateCopy(tpl.cta_label, vars);
  const footer = interpolateCopy(tpl.footer, vars);
  const safeUrl = sanitizeCtaUrl(input.ctaUrl);

  const textLines = [heading, "", body];
  if (safeUrl) {
    textLines.push("", `${ctaLabel}: ${safeUrl}`);
  }
  textLines.push("", "---", footer);

  const escapedHeading = escapeHtml(heading);
  const escapedBody = escapeHtml(body);
  const escapedFooter = escapeHtml(footer);
  const escapedCtaLabel = escapeHtml(ctaLabel);
  const escapedUrl = safeUrl ? escapeHtml(safeUrl) : null;

  const ctaBlock = escapedUrl
    ? `<p style="margin:24px 0;"><a href="${escapedUrl}" style="display:inline-block;padding:12px 20px;background:#111827;color:#ffffff;text-decoration:none;border-radius:6px;font-weight:600;">${escapedCtaLabel}</a></p>`
    : "";

  const html = [
    `<!doctype html>`,
    `<html lang="${locale}">`,
    `<body style="font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;color:#111827;line-height:1.5;max-width:600px;margin:0 auto;padding:24px;">`,
    `<h1 style="font-size:20px;margin:0 0 12px;">${escapedHeading}</h1>`,
    `<p style="margin:0 0 16px;">${escapedBody}</p>`,
    ctaBlock,
    `<hr style="border:none;border-top:1px solid #e5e7eb;margin:24px 0 12px;" />`,
    `<p style="font-size:12px;color:#6b7280;margin:0;">${escapedFooter}</p>`,
    `</body>`,
    `</html>`,
  ].join("");

  return {
    subject,
    text: textLines.join("\n"),
    html,
  };
}
