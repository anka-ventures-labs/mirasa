"use client";

/**
 * Owner's answer to one visitor question. When the question is about a recorded fact, the
 * owner fills in that fact (amount, date, choice) and a note is optional; otherwise they
 * write a reply. Answers stay private to the visitor unless the owner chooses to publish,
 * and publishing takes two steps: the first shows the exact public text, the second sends it.
 */
import { useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { CopyDictionary } from "@/lib/listings/copy";
import { describeReplyValue, parseReplyValue, replyErrorKey, type ReplyField } from "./reply-value";

export interface OwnerReplyFormProps {
  questionId: string;
  locale: "vi" | "en";
  listingTitle: string;
  questionText: string;
  /** Set when the answer can be recorded as a fact on the listing. */
  field: ReplyField | null;
  fieldLabel: string | null;
  askerCountLabel: string | null;
  dossierVersion: number;
  currentFactId: string | null;
  /** False when the question is about a fact only the home's owner may publish. */
  canPublish: boolean;
  /** Where to go once this one is settled. */
  back: { href: string; label: string };
  copy: CopyDictionary["owner_qa"];
  errors: { unknown: string; network: string; rateLimited: string };
}

interface Preview {
  confirmation: string;
  question: string;
  answer: string;
  display: { vi: string; en: string } | null;
}

function Choice({ name, checked, onChange, children }: { name: string; checked: boolean; onChange: () => void; children: ReactNode }) {
  return (
    <label className="flex min-h-12 cursor-pointer items-center gap-3 rounded-[10px] border border-line-strong px-3.5 py-2 text-base has-[:checked]:border-accent has-[:checked]:bg-paper-2 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent">
      <input type="radio" name={name} checked={checked} onChange={onChange} className="size-5 shrink-0 accent-[var(--color-accent)]" />
      <span>{children}</span>
    </label>
  );
}

export function OwnerReplyForm({ questionId, locale, listingTitle, questionText, field, fieldLabel, askerCountLabel, dossierVersion, currentFactId, canPublish, back, copy, errors }: OwnerReplyFormProps) {
  const id = useId();
  const [included, setIncluded] = useState(true);
  const [value, setValue] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [text, setText] = useState("");
  const [publish, setPublish] = useState(false);
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  // One key for the whole form: a retry after a lost response returns the first result.
  const requestKey = useRef<string | null>(null);

  const parsed = field && included ? parseReplyValue(field, value, selected) : null;
  const numeric = typeof parsed === "number";

  async function send(action: "reply" | "dismiss") {
    setError(null);
    requestKey.current ??= crypto.randomUUID();
    const payload: Record<string, unknown> = {
      question_id: questionId, action, expected_dossier_version: dossierVersion, idempotency_key: requestKey.current,
    };
    if (action === "reply") {
      const note = text.trim();
      let answer = note;
      if (field) {
        if (included && parsed === null) {
          setError(copy.error_invalid_value);
          return;
        }
        const isBoolean = field.kind === "boolean";
        const said = included
          ? isBoolean ? copy.boolean_yes_label : describeReplyValue(field, parsed, locale)
          : isBoolean ? copy.boolean_no_label : copy.fact_state_excluded;
        answer = [`${field.label}: ${said}`, note].filter(Boolean).join(". ").slice(0, 1000);
        if (publish) {
          payload.fact_state = included ? "confirmed" : "excluded";
          payload.fact_value = included ? parsed : isBoolean ? false : null;
        }
      }
      payload.answer_text = answer;
      payload.promote = publish;
      if (publish) {
        payload.expected_fact_id = field ? currentFactId : null;
        if (preview) payload.confirmation = preview.confirmation;
      }
    }
    setBusy(true);
    try {
      const res = await fetch("/api/questions/reply", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const body = (await res.json().catch(() => ({}))) as Partial<Preview> & { ok?: boolean; action?: string; error?: string };
      if (!res.ok || !body.ok) {
        setPreview(null);
        const key = replyErrorKey(body.error);
        setError(key ? copy[key] : res.status === 429 ? errors.rateLimited : errors.unknown);
        return;
      }
      if (body.action === "preview") {
        setPreview(body as Preview);
        return;
      }
      setDone(body.action === "published" ? copy.published_success : action === "dismiss" ? copy.dismissed_success : copy.replied_success);
    } catch {
      setError(errors.network);
    } finally {
      setBusy(false);
    }
  }

  const label = "block text-base font-semibold";
  return (
    <div className="mx-auto max-w-xl">
      <h1 className="font-display text-3xl leading-tight font-semibold text-balance sm:text-4xl">{copy.page_title}</h1>
      <p className="mt-2 text-ink-2">{listingTitle}</p>

      <section className="mt-6 rounded-xl bg-paper-3 p-5" aria-label={copy.question_label}>
        <p className="text-[15px] text-ink-2">{copy.question_label}{fieldLabel ? `: ${fieldLabel}` : ""}</p>
        <p className="mt-1.5 text-xl leading-snug font-semibold whitespace-pre-line">{questionText}</p>
        {askerCountLabel ? <p className="mt-2 text-sm text-ink-3">{askerCountLabel}</p> : null}
      </section>

      {done ? (
        <div role="status" className="mt-8 border-l-[3px] border-ok py-1 pl-4" data-testid="reply-done">
          <p className="text-[17px] font-semibold text-ok">{done}</p>
          <a href={back.href} className="text-link mt-1">{back.label}</a>
        </div>
      ) : (
        <form
          onSubmit={(e: FormEvent) => {
            e.preventDefault();
            void send("reply");
          }}
          // What was previewed is what gets published, so any edit asks for a new preview.
          onChange={() => setPreview(null)}
          className="mt-8 space-y-7"
          data-testid="reply-form"
        >
          {field ? (
            <fieldset className="space-y-3">
              <legend className={label}>{copy.answer_label}</legend>
              <div className="grid gap-2 sm:grid-cols-2">
                <Choice name={`${id}-state`} checked={included} onChange={() => setIncluded(true)}>{field.kind === "boolean" ? copy.boolean_yes_label : copy.fact_state_confirmed}</Choice>
                <Choice name={`${id}-state`} checked={!included} onChange={() => setIncluded(false)}>{field.kind === "boolean" ? copy.boolean_no_label : copy.fact_state_excluded}</Choice>
              </div>
              {included && field.kind !== "boolean" ? (
                field.kind === "enum" ? (
                  <select aria-label={field.label} value={value} onChange={(e) => setValue(e.target.value)} required className="field">
                    <option value="">{copy.select_placeholder}</option>
                    {field.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
                  </select>
                ) : field.kind === "enum_set" ? (
                  <div role="group" aria-label={field.label} className="grid gap-x-4 sm:grid-cols-2">
                    {field.options.map((o) => (
                      <label key={o.value} className="flex min-h-11 items-center gap-3">
                        <input type="checkbox" checked={selected.includes(o.value)} onChange={(e) => setSelected((s) => (e.target.checked ? [...s, o.value] : s.filter((v) => v !== o.value)))} className="size-5 accent-[var(--color-accent)]" />
                        {o.label}
                      </label>
                    ))}
                  </div>
                ) : (
                  <div>
                    <input
                      type={field.kind === "date" ? "date" : "text"}
                      inputMode={["money_vnd", "integer", "months"].includes(field.kind) ? "numeric" : ["area", "decimal"].includes(field.kind) ? "decimal" : undefined}
                      aria-label={field.label}
                      value={value}
                      onChange={(e) => setValue(e.target.value)}
                      required
                      maxLength={500}
                      placeholder={field.label}
                      className="field"
                    />
                    {numeric ? <p className="mt-1.5 text-[15px] text-ink-2" aria-live="polite">{field.label}: <strong>{describeReplyValue(field, parsed, locale)}</strong></p> : null}
                  </div>
                )
              ) : null}
            </fieldset>
          ) : null}

          <div>
            <label htmlFor={`${id}-text`} className={label}>{field ? copy.optional_note_label : copy.answer_label}</label>
            <textarea
              id={`${id}-text`}
              required={!field}
              maxLength={field ? 600 : 1000}
              rows={field ? 2 : 4}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={field ? copy.optional_note_placeholder : copy.answer_placeholder}
              className="field mt-2"
            />
          </div>

          {canPublish ? <fieldset className="space-y-2">
            <legend className="sr-only">{copy.publish_toggle_label}</legend>
            <Choice name={`${id}-audience`} checked={!publish} onChange={() => setPublish(false)}>{copy.publish_option_private}</Choice>
            <Choice name={`${id}-audience`} checked={publish} onChange={() => setPublish(true)}>{copy.publish_option_public}</Choice>
            <p className="text-sm leading-relaxed text-ink-3">{copy.publish_toggle_hint}</p>
          </fieldset> : null}

          {preview ? (
            <section role="status" aria-label={copy.publish_toggle_label} className="rounded-xl border border-line-strong p-5" data-testid="reply-preview">
              <p className="text-[15px] font-semibold text-ink-2">{copy.publish_toggle_label}</p>
              <p className="mt-2 font-semibold whitespace-pre-line">{preview.question}</p>
              <p className="mt-1 whitespace-pre-line">{preview.answer}</p>
              {preview.display ? <p className="mt-2 text-ink-2">{fieldLabel}: <strong>{preview.display[locale]}</strong></p> : null}
            </section>
          ) : null}

          {error ? <p role="alert" className="border-l-[3px] border-warn py-1 pl-3 text-warn">{error}</p> : null}

          <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
            <button type="submit" disabled={busy} className="btn btn-primary min-h-12 px-6">{preview ? copy.publish_option_public : copy.submit_reply_cta}</button>
            <button type="button" disabled={busy} onClick={() => void send("dismiss")} className="text-link">{copy.dismiss_cta}</button>
          </div>
        </form>
      )}
    </div>
  );
}
