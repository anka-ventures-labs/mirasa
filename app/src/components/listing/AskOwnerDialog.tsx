"use client";

/**
 * Ask-the-owner escalation (§5.3.4): a native modal <dialog> opened from any
 * "Ask owner" chip (fact rows, Mira answers). `POST /api/questions` with Turnstile.
 * On any failure the visitor's text stays in the box.
 */
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { submitQuestion, type SubmitOutcome } from "@/lib/listings/client-api";
import type { CommonCopy, ListingCopy } from "@/lib/listings/copy";
import { onListingEvent } from "@/lib/listings/events";
import type { Locale } from "@/lib/listings/schema";
import { TurnstileSlot } from "./Turnstile";

export type AskOwnerDialogProps = {
  slug: string;
  locale: Locale;
  turnstileSiteKey: string;
  copy: {
    ask: ListingCopy["ask_owner"];
    turnstileLoading: string;
    common: Pick<CommonCopy, "close" | "network_error" | "rate_limited" | "unknown_error">;
  };
};

type Status = "idle" | "submitting" | "success";

export function AskOwnerDialog({ slug, locale, turnstileSiteKey, copy }: AskOwnerDialogProps) {
  const A = copy.ask;
  const id = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const [field, setField] = useState<{ key: string | null; label: string | null }>({ key: null, label: null });
  const [text, setText] = useState("");
  const [email, setEmail] = useState("");
  const [optIn, setOptIn] = useState(false);
  const [status, setStatus] = useState<Status>("idle");
  const [notified, setNotified] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [opened, setOpened] = useState(false);
  const [token, setToken] = useState<string | null>(null);
  const [resetSignal, setResetSignal] = useState(0);

  useEffect(
    () =>
      onListingEvent("mirasa:ask-owner", (d) => {
        openerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setField({ key: d.fieldKey, label: d.label });
        if (d.text) setText(d.text.slice(0, 500));
        if (status === "success") {
          setStatus("idle");
          if (!d.text) setText("");
        }
        setError(null);
        setOpened(true);
        const dlg = dialogRef.current;
        if (dlg && !dlg.open) dlg.showModal();
        requestAnimationFrame(() => textRef.current?.focus());
      }),
    [status],
  );

  const messageFor = (o: SubmitOutcome): string => {
    switch (o.kind) {
      case "turnstile":
        return A.turnstile_error;
      case "rate_limited":
        return copy.common.rate_limited;
      case "network":
        return copy.common.network_error;
      case "storage":
      case "unknown":
      case "validation":
      default:
        return A.storage_failed_error;
    }
  };

  const onSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const q = text.trim();
    if (!q) return;
    setStatus("submitting");
    setError(null);
    const wantsNotify = optIn && email.trim().length > 0;
    const outcome = await submitQuestion({
      slug,
      locale,
      field_key: field.key,
      question_text: q.slice(0, 500),
      notify_email: wantsNotify ? email.trim() : null,
      notify_opt_in: wantsNotify,
      turnstile_token: token,
    });
    if (outcome.kind === "success") {
      setNotified(wantsNotify);
      setStatus("success");
      return;
    }
    setStatus("idle");
    setError(messageFor(outcome));
    if (outcome.kind === "turnstile") setResetSignal((n) => n + 1);
  };


  return (
    <dialog
      ref={dialogRef}
      id="ask-owner"
      aria-labelledby={`${id}-title`}
      onClose={() => {
        const opener = openerRef.current;
        openerRef.current = null;
        if (opener?.isConnected) opener.focus({ preventScroll: true });
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) dialogRef.current?.close();
      }}
      className="m-auto w-[min(32rem,calc(100vw-2rem))] max-w-none rounded-xl border border-line bg-paper p-0 text-ink max-sm:mb-0 max-sm:w-full max-sm:rounded-b-none"
      data-testid="ask-owner-dialog"
    >
      <div className="max-h-[85dvh] overflow-y-auto p-5 sm:p-6">
        <div className="flex items-start gap-3">
          <div className="min-w-0 flex-1">
            <h2 id={`${id}-title`} className="font-display text-2xl leading-tight font-semibold">{A.dialog_title}</h2>
            <p className="mt-1.5 text-[15px] leading-relaxed text-ink-2">{A.dialog_subtitle}</p>
          </div>
          <button
            type="button"
            onClick={() => dialogRef.current?.close()}
            className="focus-ring -mt-1.5 -mr-2 grid size-11 shrink-0 place-items-center rounded-md text-ink-2 hover:bg-paper-2"
            aria-label={copy.common.close}
          >
            <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </div>

        {status === "success" ? (
          <div className="mt-5 border-l-[3px] border-ok py-1 pl-4" role="status" data-testid="ask-success">
            <p className="font-semibold text-ok">{A.success_title}</p>
            <p className="mt-1 text-[15px] text-ink-2">{notified ? A.success_with_notify : A.success_body}</p>
          </div>
        ) : (
          <form className="mt-5 space-y-4" onSubmit={onSubmit} method="post" action="#ask-owner">
            {field.label ? (
              <p className="font-semibold">{field.label}</p>
            ) : null}
            <div>
              <label htmlFor={`${id}-q`} className="block text-[15px] font-medium">{A.question_label}</label>
              <textarea
                ref={textRef}
                id={`${id}-q`}
                value={text}
                onChange={(e) => setText(e.target.value)}
                required
                rows={4}
                maxLength={500}
                placeholder={A.question_placeholder}
                aria-describedby={`${id}-limit ${id}-disc`}
                className="field mt-1.5 block"
              />
              <p id={`${id}-limit`} className="mt-1 flex justify-between text-sm text-ink-3">
                <span>{A.char_limit_note}</span>
                <span className="tabular-nums" aria-hidden>{text.length}/500</span>
              </p>
            </div>
            <div>
              <label htmlFor={`${id}-e`} className="block text-[15px] font-medium">{A.notify_email_label}</label>
              <input id={`${id}-e`} type="email" value={email} aria-describedby={`${id}-e-note`} onChange={(e) => {
                // Typing an address into "email for the answer" is the request; it stays reversible.
                if (!email && e.target.value) setOptIn(true);
                setEmail(e.target.value);
              }} maxLength={254} autoComplete="email" placeholder={A.notify_email_placeholder} className="field mt-1.5 block" />
              {email.trim() ? (
                <label className="mt-1 flex min-h-11 items-center gap-2.5 text-[15px]">
                  <input type="checkbox" checked={optIn} onChange={(e) => setOptIn(e.target.checked)} className="size-5 shrink-0 accent-[var(--color-accent)]" />
                  {A.notify_opt_in}
                </label>
              ) : null}
              <p id={`${id}-e-note`} className="mt-1.5 text-sm leading-relaxed text-ink-3">{email.trim() && optIn ? "" : A.no_email_warning}</p>
            </div>
            <p id={`${id}-disc`} className="text-sm leading-relaxed text-ink-2">{A.disclosure_notice}</p>
            <TurnstileSlot
              siteKey={turnstileSiteKey}
              action="question_submit"
              active={opened}
              locale={locale}
              loadingLabel={copy.turnstileLoading}
              resetSignal={resetSignal}
              onToken={setToken}
            />
            {error ? <p className="border-l-[3px] border-warn py-1 pl-3 text-[15px] text-warn" role="alert" data-testid="ask-error">{error}</p> : null}
            <button
              type="submit"
              disabled={status === "submitting"}
              className="btn btn-primary min-h-12 w-full"
            >
              {A.submit_cta}
            </button>
          </form>
        )}
      </div>
    </dialog>
  );
}
