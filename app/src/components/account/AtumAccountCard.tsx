"use client";

/** `/account`: connect Atum in one tap, and recovery codes for an account without an email. */
import { useState, type FormEvent } from "react";
import type { AtumAccountStatus } from "@/lib/atum/store";
import type { CopyDictionary } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import { atumPost, openAtum, signinPath } from "./atum-client";
import { AtumMark } from "./AtumMark";

export type AtumAccountCardProps = {
  locale: Locale;
  status: AtumAccountStatus;
  copy: CopyDictionary["auth_account"]["atum"];
};

export function AtumAccountCard({ locale, status, copy }: AtumAccountCardProps) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const connect = async () => {
    setBusy(true);
    setError(null);
    const step = await openAtum("link", "/account", locale);
    if (step.state === "sign_in") window.location.assign(signinPath(locale, { next: "/account" }));
    setError(copy.messages[step.state === "message" ? step.code : "unavailable"].title);
    setBusy(false);
  };

  return (
    <section aria-labelledby="atum-account-title" className="mt-8 rounded-xl bg-paper-3 p-5" data-testid="account-atum">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 id="atum-account-title" className="text-lg font-semibold">{copy.account_title}</h2>
          {status.linked ? null : <p className="mt-1 text-[15px] leading-relaxed text-ink-2">{copy.account_body}</p>}
        </div>
        {status.linked ? (
          <p className="font-semibold text-accent" data-testid="account-atum-linked">{copy.linked_label}</p>
        ) : (
          <button type="button" onClick={() => void connect()} disabled={busy} className="btn btn-primary min-h-12" data-testid="account-atum-connect">
            <AtumMark tone="light" />
            {busy ? copy.opening : copy.connect_cta}
          </button>
        )}
      </div>
      {error ? <p role="alert" className="mt-3 text-[15px] text-warn">{error}</p> : null}
      {status.atum_only ? <RecoveryCodes remaining={status.recovery_codes} copy={copy} /> : null}
    </section>
  );
}

function RecoveryCodes({ remaining, copy }: { remaining: number; copy: AtumAccountCardProps["copy"] }) {
  const [codes, setCodes] = useState<readonly string[] | null>(null);
  const [typed, setTyped] = useState("");
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const post = async (body: Record<string, unknown>) => {
    setError(null);
    const step = await atumPost("recovery", body);
    if (step.state === "codes") setCodes(step.codes);
    else if (step.state === "saved") {
      setSaved(true);
      setCodes(null);
    } else setError(copy.messages[step.state === "message" ? step.code : "unavailable"].title);
  };
  const confirm = (event: FormEvent) => {
    event.preventDefault();
    void post({ action: "confirm", code: typed });
  };

  return (
    <div className="mt-5 border-t border-line pt-4" data-testid="account-atum-recovery">
      <h3 className="font-semibold">{copy.codes_title}</h3>
      {codes ? (
        <form onSubmit={confirm} noValidate>
          <p className="mt-1 text-[15px] leading-relaxed text-ink-2">{copy.codes_warning}</p>
          <ul className="mt-3 grid gap-1 font-mono text-[15px] select-all sm:grid-cols-2">
            {codes.map((code) => <li key={code}>{code}</li>)}
          </ul>
          <label htmlFor="atum-confirm-code" className="mt-4 block text-sm font-medium">{copy.recovery_label}</label>
          <input id="atum-confirm-code" value={typed} onChange={(e) => setTyped(e.target.value)} autoComplete="off" spellCheck={false} maxLength={40} className="field mt-1.5 font-mono" />
          <button type="submit" disabled={!typed.trim()} className="btn btn-primary mt-3 min-h-12">{copy.codes_confirm_cta}</button>
        </form>
      ) : (
        <>
          <p className="mt-1 text-[15px] leading-relaxed text-ink-2">{saved ? copy.codes_saved : copy.codes_body}</p>
          {saved ? null : (
            <div className="mt-3 flex flex-wrap items-center gap-4">
              <button type="button" onClick={() => void post({ action: "stage" })} className="btn btn-secondary min-h-12">{copy.codes_create_cta}</button>
              {remaining > 0 ? <span className="text-[15px] text-ink-2">{interpolate(copy.codes_remaining, { count: remaining })}</span> : null}
            </div>
          )}
        </>
      )}
      {error ? <p role="alert" className="mt-3 text-[15px] text-warn">{error}</p> : null}
    </div>
  );
}
