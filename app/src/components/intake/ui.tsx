"use client";

/**
 * Small, accessible form primitives shared by the intake cards. No strings of their
 * own: every label arrives from the locked copy slices.
 */
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import type { IntakeCardId } from "./intake-client";

export type SaveState = "idle" | "dirty" | "saving" | "saved" | "error";

export const inputClass =
  "field block w-full min-w-0 aria-[invalid=true]:border-warn aria-[invalid=true]:ring-warn/20";

export function cardDomId(id: IntakeCardId): string {
  return `card-${id}`;
}

export function CheckIcon({ className = "size-4" }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
      <path d="m5 12.5 4.2 4.2L19 7" />
    </svg>
  );
}

export function Spinner({ className = "size-4" }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={`${className} animate-spin`} fill="none">
      <circle cx="12" cy="12" r="9" stroke="currentColor" strokeOpacity="0.2" strokeWidth="3" />
      <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="3" strokeLinecap="round" />
    </svg>
  );
}

/** A numbered checklist card. The heading takes focus when Mira requests the card. */
export function IntakeCard({
  id,
  title,
  subtitle,
  aside,
  children,
  highlighted,
}: {
  id: IntakeCardId;
  title: string;
  subtitle?: string;
  aside?: ReactNode;
  children: ReactNode;
  highlighted?: boolean;
}) {
  const headingId = `${cardDomId(id)}-title`;
  return (
    <section
      id={cardDomId(id)}
      aria-labelledby={headingId}
      data-testid={`intake-card-${id}`}
      className={`scroll-mt-24 rounded-xl border bg-paper p-5 sm:p-7 ${
        highlighted ? "border-accent ring-2 ring-accent/25" : "border-line"
      }`}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 max-w-xl">
          <h2 id={headingId} tabIndex={-1} className="font-display text-[22px] leading-snug font-semibold text-ink focus:outline-none">
            {title}
          </h2>
          {subtitle ? <p className="mt-1.5 text-sm leading-relaxed text-ink-2">{subtitle}</p> : null}
        </div>
        {aside ? <div className="shrink-0">{aside}</div> : null}
      </div>
      <div className="mt-5">{children}</div>
    </section>
  );
}

export function Field({
  label,
  hint,
  children,
  htmlFor,
}: {
  label: string;
  hint?: ReactNode;
  children: ReactNode;
  htmlFor: string;
}) {
  return (
    <div className="min-w-0">
      <label htmlFor={htmlFor} className="mb-1.5 block text-sm font-semibold text-ink-2">
        {label}
      </label>
      {children}
      {hint ? <div className="mt-1.5 text-xs leading-relaxed text-ink-3">{hint}</div> : null}
    </div>
  );
}

export function TextInput({
  label,
  value,
  onChange,
  onBlur,
  hint,
  inputMode,
  autoComplete = "off",
  invalid,
  maxLength,
  testId,
  suffix,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  hint?: ReactNode;
  inputMode?: "text" | "numeric" | "decimal";
  autoComplete?: string;
  invalid?: boolean;
  maxLength?: number;
  testId?: string;
  suffix?: string;
}) {
  const id = useId();
  const hintId = hint ? `${id}-hint` : undefined;
  return (
    <Field label={label} htmlFor={id} hint={hint ? <span id={hintId}>{hint}</span> : undefined}>
      <div className="relative">
        <input
          id={id}
          type="text"
          value={value}
          inputMode={inputMode}
          autoComplete={autoComplete}
          maxLength={maxLength}
          aria-invalid={invalid || undefined}
          aria-describedby={hintId}
          data-testid={testId}
          onChange={(e) => onChange(e.target.value)}
          onBlur={onBlur}
          className={`${inputClass} ${suffix ? "pr-14" : ""}`}
        />
        {suffix ? (
          <span aria-hidden className="pointer-events-none absolute inset-y-0 right-3.5 flex items-center text-xs font-semibold text-ink-3">
            {suffix}
          </span>
        ) : null}
      </div>
    </Field>
  );
}

export function TextArea({
  label,
  value,
  onChange,
  onBlur,
  maxLength,
  rows = 3,
  testId,
}: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  onBlur?: () => void;
  maxLength?: number;
  rows?: number;
  testId?: string;
}) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id}>
      <textarea
        id={id}
        value={value}
        rows={rows}
        maxLength={maxLength}
        data-testid={testId}
        onChange={(e) => onChange(e.target.value)}
        onBlur={onBlur}
        className={`${inputClass} resize-y leading-relaxed`}
      />
    </Field>
  );
}

export function SelectInput({
  label,
  value,
  options,
  blankLabel,
  onChange,
  testId,
}: {
  label: string;
  value: string;
  options: Array<{ value: string; label: string }>;
  blankLabel: string;
  onChange: (value: string) => void;
  testId?: string;
}) {
  const id = useId();
  return (
    <Field label={label} htmlFor={id}>
      <select
        id={id}
        value={value}
        data-testid={testId}
        onChange={(e) => onChange(e.target.value)}
        className={`${inputClass} appearance-none bg-[length:16px] bg-[right_0.85rem_center] bg-no-repeat pr-9`}
        style={{
          backgroundImage:
            "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24' fill='none' stroke='%23743923' stroke-width='2'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E\")",
        }}
      >
        <option value="">{blankLabel}</option>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
    </Field>
  );
}

/** Radio group rendered as a segmented control (keyboard: arrows move, Tab leaves). */
export function Segmented<T extends string>({
  legend,
  value,
  options,
  onChange,
  testId,
  size = "md",
}: {
  legend: string;
  value: T;
  options: Array<{ value: T; label: string; tone?: "ok" | "warn" | "muted" }>;
  onChange: (value: T) => void;
  testId?: string;
  size?: "sm" | "md";
}) {
  const name = useId();
  return (
    <fieldset className="min-w-0" data-testid={testId}>
      <legend className="mb-1.5 block text-sm font-semibold text-ink-2">{legend}</legend>
      <div className="flex flex-wrap gap-1.5 rounded-[10px] border border-line-strong p-1">
        {options.map((o) => {
          const active = o.value === value;
          const tone =
            o.tone === "ok" ? "bg-ok text-paper" : o.tone === "warn" ? "bg-warn text-paper" : o.tone === "muted" ? "bg-ink-2 text-paper" : "bg-ink text-paper";
          return (
            <label
              key={o.value}
              className={`relative flex min-w-0 flex-1 cursor-pointer items-center justify-center rounded-md px-3 text-center font-semibold transition has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-1 has-[:focus-visible]:outline-accent ${
                size === "sm" ? "min-h-11 py-1.5 text-sm" : "min-h-11 py-2 text-[15px]"
              } ${active ? tone : "text-ink-2 hover:bg-paper-2"}`}
            >
              <input
                type="radio"
                name={name}
                value={o.value}
                checked={active}
                onChange={() => onChange(o.value)}
                className="sr-only"
              />
              {o.label}
            </label>
          );
        })}
      </div>
    </fieldset>
  );
}

export function SaveIndicator({
  state,
  labels,
  onRetry,
}: {
  state: SaveState;
  labels: { saving: string; saved: string; error: string; retry: string };
  onRetry: () => void;
}) {
  return (
    <div className="flex items-center justify-end" aria-live="polite" data-testid="save-indicator" data-state={state}>
      {state === "saving" ? (
        <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-ink-3">
          <Spinner className="size-3.5" />
          {labels.saving}
        </span>
      ) : state === "saved" ? (
        <span className="inline-flex items-center gap-1.5 rounded-full bg-ok/10 px-2.5 py-1 text-xs font-semibold text-ok">
          <CheckIcon className="size-3.5" />
          {labels.saved}
        </span>
      ) : state === "error" ? (
        <span className="inline-flex flex-wrap items-center justify-end gap-2 text-xs font-semibold text-warn" role="alert">
          {labels.error}
          <button
            type="button"
            onClick={onRetry}
            className="text-link !text-warn"
          >
            {labels.retry}
          </button>
        </span>
      ) : null}
    </div>
  );
}

export type SaveOutcome = { ok: true } | { ok: false; message: string };

/**
 * Debounced autosave. `schedule()` after each edit; `flush()` on blur or an explicit
 * save. The latest builder always wins, and a save never runs twice at once.
 */
export function useAutosave(run: () => Promise<SaveOutcome>, delayMs = 900) {
  const [state, setState] = useState<SaveState>("idle");
  const [message, setMessage] = useState<string>("");
  const runRef = useRef(run);
  runRef.current = run;
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const busy = useRef(false);
  const again = useRef(false);
  const dirty = useRef(false);

  const execute = useCallback(async () => {
    if (timer.current) {
      clearTimeout(timer.current);
      timer.current = null;
    }
    if (!dirty.current) return;
    if (busy.current) {
      again.current = true;
      return;
    }
    busy.current = true;
    dirty.current = false;
    setState("saving");
    const outcome = await runRef.current();
    busy.current = false;
    if (outcome.ok) {
      setState(dirty.current ? "dirty" : "saved");
    } else {
      dirty.current = true;
      setMessage(outcome.message);
      setState("error");
    }
    if (again.current) {
      again.current = false;
      if (outcome.ok) void execute();
    }
  }, []);

  const schedule = useCallback(() => {
    dirty.current = true;
    setState((s) => (s === "saving" ? s : "dirty"));
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => void execute(), delayMs);
  }, [delayMs, execute]);

  const flush = useCallback(() => void execute(), [execute]);

  const retry = useCallback(() => {
    dirty.current = true;
    void execute();
  }, [execute]);

  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );

  return { state, message, schedule, flush, retry };
}
