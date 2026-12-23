"use client";

/**
 * Lead capture (§3.4.9, §4.8): name + phone or email + explicit consent, Turnstile,
 * `POST /api/leads`. A duplicate lead gets the same acknowledgement as a fresh one.
 * The section is server-rendered and readable without JavaScript.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { submitLead, type SubmitOutcome } from "@/lib/listings/client-api";
import type { CommonCopy, ListingCopy } from "@/lib/listings/copy";
import { onListingEvent } from "@/lib/listings/events";
import type { Locale } from "@/lib/listings/schema";
import { TurnstileSlot } from "./Turnstile";

export type LeadFormProps = {
  slug: string;
  locale: Locale;
  copyVersion: number;
  turnstileSiteKey: string;
  legal: { privacyHref: string; privacyLabel: string; termsHref: string; termsLabel: string };
  reportHref: string;
  copy: {
    report: string;
    form: ListingCopy["lead_form"];
    common: Pick<CommonCopy, "unknown_error" | "network_error" | "rate_limited">;
  };
};

type Status = "idle" | "submitting" | "success";

const field = "field mt-1.5 block aria-[invalid=true]:border-warn";
const labelCls = "block text-[15px] font-medium";
const inlineLink = "focus-ring rounded-sm font-medium text-accent underline underline-offset-4";

export function LeadForm({ slug, locale, copyVersion, turnstileSiteKey, legal, reportHref, copy }: LeadFormProps) {
  const F = copy.form;
  // "(không bắt buộc)" / "(optional)", as the locked labels already phrase it.
  const optional = /\([^)]+\)\s*$/.exec(F.message_label)?.[0] ?? "";
  const id = useId();
  const sectionRef = useRef<HTMLElement>(null);
  const nameRef = useRef<HTMLInputElement>(null);
  const [status, setStatus] = useState<Status>("idle");
  const [error, setError] = useState<string | null>(null);
  const [contactError, setContactError] = useState(false);
  const [consentError, setConsentError] = useState(false);
  const [engaged, setEngaged] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);
  // Submission needs JS (Turnstile, JSON API). Until hydration the button stays disabled
  // and the form posts nowhere, so contact details can never land in a URL.
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);

  useEffect(
    () =>
      onListingEvent("mirasa:open-lead", () => {
        setEngaged(true);
        sectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
        setTimeout(() => nameRef.current?.focus({ preventScroll: true }), 350);
      }),
    [],
  );

  const messageFor = (o: SubmitOutcome): string | null => {
    switch (o.kind) {
      case "success":
        return null;
      case "turnstile":
        return F.turnstile_error;
      case "rate_limited":
        return copy.common.rate_limited;
      case "validation":
        if (o.code === "contact_required") return F.contact_required_error;
        if (o.code === "consent_required") return F.consent_required_error;
        return copy.common.unknown_error;
      case "network":
        return copy.common.network_error;
      default:
        return copy.common.unknown_error;
    }
  };

  const onSubmit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const fd = new FormData(e.currentTarget);
    const str = (k: string) => {
      const v = fd.get(k);
      return typeof v === "string" && v.trim() ? v.trim() : null;
    };
    const phone = str("phone");
    const email = str("email");
    const consent = fd.get("consent") === "on";
    setContactError(!phone && !email);
    setConsentError(!consent);
    setError(null);
    if (!phone && !email) return;
    if (!consent) return;
    setStatus("submitting");
    const outcome = await submitLead({
      slug,
      locale,
      source: "page_form",
      name: str("name") ?? "",
      phone,
      email,
      zalo: fd.get("zalo_same") === "on" ? phone : null,
      intent: "viewing",
      preferred_time: str("preferred_time"),
      message: str("message"),
      consent: true,
      consent_notice: "listing.lead_form.privacy_notice",
      copy_version: copyVersion,
      context: null,
      turnstile_token: token,
    });
    if (outcome.kind === "success") {
      setStatus("success");
      return;
    }
    setStatus("idle");
    setError(messageFor(outcome));
    if (outcome.kind === "turnstile") setResetSignal((n) => n + 1);
  };

  return (
    <section ref={sectionRef} id="contact" aria-labelledby={`${id}-title`} className="scroll-mt-24" data-testid="lead-form">
      <h2 id={`${id}-title`} className="font-display text-[1.75rem] leading-tight font-semibold">{F.book_viewing_cta}</h2>
      <p className="mt-1.5 text-[15px] leading-relaxed text-ink-2">{F.subtitle}</p>

      {status === "success" ? (
        <div className="mt-5 border-l-[3px] border-ok py-1 pl-4" role="status" data-testid="lead-success">
          <p className="text-[17px] font-semibold text-ok">{F.success_title}</p>
          <p className="mt-1 text-[15px] leading-relaxed text-ink-2">{F.success_body}</p>
        </div>
      ) : (
        <form method="post" action="#contact" className="mt-5 max-w-xl space-y-4 rounded-xl border border-line bg-paper-2 p-4 sm:p-6" onSubmit={onSubmit} onFocus={() => setEngaged(true)}>
          <div>
            <label htmlFor={`${id}-name`} className={labelCls}>{F.name_label}</label>
            <input ref={nameRef} id={`${id}-name`} name="name" required maxLength={120} autoComplete="name" placeholder={F.name_placeholder} className={field} />
          </div>
          <div>
            <label htmlFor={`${id}-phone`} className={labelCls}>{F.phone_label}</label>
            <input id={`${id}-phone`} name="phone" type="tel" inputMode="tel" maxLength={32} autoComplete="tel" placeholder={F.phone_placeholder} className={field} aria-invalid={contactError} aria-describedby={contactError ? `${id}-contact-err` : undefined} />
            {contactError ? <p id={`${id}-contact-err`} className="mt-1.5 text-[15px] text-warn" role="alert">{F.contact_required_error}</p> : null}
            <label className="mt-1 flex min-h-11 items-center gap-2.5 text-[15px]">
              <input type="checkbox" name="zalo_same" className="size-5 shrink-0 accent-[var(--color-accent)]" />
              {F.zalo_same_checkbox}
            </label>
          </div>
          <div>
            <label htmlFor={`${id}-email`} className={labelCls}>{F.email_label} <span className="font-normal text-ink-3">{optional}</span></label>
            <input id={`${id}-email`} name="email" type="email" maxLength={254} autoComplete="email" placeholder={F.email_placeholder} className={field} aria-invalid={contactError} aria-describedby={contactError ? `${id}-contact-err` : undefined} />
          </div>
          <details className="group">
            <summary className="text-link list-none text-[15px]">{F.add_note_toggle}</summary>
            <div className="space-y-4 pt-2">
              <div>
                <label htmlFor={`${id}-time`} className={labelCls}>{F.preferred_time_label}</label>
                <input id={`${id}-time`} name="preferred_time" maxLength={120} placeholder={F.preferred_time_placeholder} className={field} />
              </div>
              <div>
                <label htmlFor={`${id}-msg`} className={labelCls}>{F.message_label}</label>
                <textarea id={`${id}-msg`} name="message" rows={3} maxLength={1000} placeholder={F.message_placeholder} className={field} />
              </div>
            </div>
          </details>
          <div className="border-t border-line pt-4">
            <label className="flex min-h-11 items-start gap-2.5 text-[15px] leading-snug">
              <input type="checkbox" name="consent" className="mt-px size-5 shrink-0 accent-[var(--color-accent)]" aria-describedby={`${id}-notice`} aria-invalid={consentError} />
              {F.consent_checkbox}
            </label>
            {consentError ? <p className="mt-1 text-[15px] text-warn" role="alert">{F.consent_required_error}</p> : null}
            <div className="mt-2 text-sm leading-relaxed text-ink-2" id={`${id}-notice`}>
              <p>{F.privacy_notice}</p>
              <p className="flex gap-5">
                <a href={legal.privacyHref} className={`${inlineLink} inline-flex min-h-11 items-center`}>{legal.privacyLabel}</a>
                <a href={legal.termsHref} className={`${inlineLink} inline-flex min-h-11 items-center`}>{legal.termsLabel}</a>
              </p>
            </div>
          </div>
          <TurnstileSlot
            siteKey={turnstileSiteKey}
            action="lead_submit"
            active={engaged}
            locale={locale}
            loadingLabel={F.turnstile_loading}
            resetSignal={resetSignal}
            onToken={setToken}
          />
          {error ? <p className="border-l-[3px] border-warn py-1 pl-3 text-[15px] text-warn" role="alert" data-testid="lead-error">{error}</p> : null}
          <button type="submit" disabled={!hydrated || status === "submitting"} className="btn btn-primary min-h-12 w-full text-base">
            {status === "submitting" ? F.submitting_cta : F.submit_cta}
          </button>
        </form>
      )}
      <a href={reportHref} className="text-link mt-2 text-sm !font-medium" data-testid="report-listing">{copy.report}</a>
    </section>
  );
}
