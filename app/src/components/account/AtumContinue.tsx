"use client";

/**
 * `/signin/atum`: what happens after Atum confirmed who someone is. Most people see only
 * the spinner. Somebody whose Atum account is new to Mirasa answers one question.
 * The server decides every step (src/lib/atum/flow.ts); this only shows it.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import type { AtumMessage, AtumStep } from "@/lib/atum/step";
import type { CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { atumPost, openAtum, signinPath } from "./atum-client";

/** About half a minute; the signed confirmation normally arrives in the first second. */
const POLL_DELAYS = [300, 700, 1200, 2000, 3000, 4000, 5000, 6000, 8000];

type Screen = { view: "working" } | { view: "choose"; signup: boolean } | { view: "slow" } | { view: "recover" } | { view: "message"; code: AtumMessage };

export type AtumContinueProps = {
  locale: Locale;
  next: string;
  initialMessage: AtumMessage | null;
  recover: boolean;
  /** This browser already holds a Mirasa session, so a retry connects instead of signing in. */
  signedIn: boolean;
  /** False in recovery-only mode. */
  loginEnabled: boolean;
  consentNotice: string;
  copy: CopyDictionary["auth_account"]["atum"];
};

export function AtumContinue({ locale, next, initialMessage, recover, signedIn, loginEnabled, consentNotice, copy }: AtumContinueProps) {
  const [screen, setScreen] = useState<Screen>(
    recover ? { view: "recover" } : initialMessage ? { view: "message", code: initialMessage } : { view: "working" },
  );
  const [code, setCode] = useState("");
  const [codeError, setCodeError] = useState<string | null>(null);
  const started = useRef(false);

  const follow = useCallback(async (first: AtumStep) => {
    let step = first;
    let polls = 0;
    setScreen({ view: "working" });
    for (;;) {
      switch (step.state) {
        case "go":
          window.location.replace(step.url);
          return;
        case "sign_in":
          window.location.assign(signinPath(locale, { atum_connect: "1", next }));
          return;
        case "connect":
          step = await atumPost("decision", { action: "connect" });
          continue;
        case "restart":
          step = await openAtum(step.intent, step.next, locale);
          continue;
        case "pending":
          if (polls === POLL_DELAYS.length) {
            setScreen({ view: "slow" });
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, POLL_DELAYS[polls]));
          polls += 1;
          step = await atumPost("status");
          continue;
        case "choose":
          setScreen({ view: "choose", signup: step.signup });
          return;
        case "message":
          setScreen({ view: "message", code: step.code });
          return;
        default:
          setScreen({ view: "message", code: "unavailable" });
          return;
      }
    }
  }, [locale, next]);

  const run = useCallback(async (request: Promise<AtumStep>) => {
    setScreen({ view: "working" });
    await follow(await request);
  }, [follow]);

  useEffect(() => {
    if (started.current || recover || initialMessage) return;
    started.current = true;
    void run(atumPost("status"));
  }, [run, recover, initialMessage]);

  const redeem = async (event: FormEvent) => {
    event.preventDefault();
    setCodeError(null);
    const step = await atumPost("recovery", { action: "redeem", code, locale });
    if (step.state === "go") window.location.replace(step.url);
    else setCodeError(copy.messages[step.state === "message" ? step.code : "unavailable"].title);
  };

  const button = (label: string, onClick: () => void, primary = false) => (
    <button type="button" onClick={onClick} className={`btn ${primary ? "btn-primary" : "btn-secondary"} min-h-12 w-full`}>{label}</button>
  );
  const retry = () => void run(openAtum(signedIn ? "link" : "login", next, locale));
  const accountPath = locale === "en" ? "/account?lang=en" : "/account";
  const otherSignIn = signedIn
    ? <a href={accountPath} className="text-link justify-center">{copy.account_cta}</a>
    : <a href={signinPath(locale, { next })} className="text-link justify-center">{copy.other_signin_cta}</a>;
  const useCode = <button type="button" onClick={() => setScreen({ view: "recover" })} className="text-link justify-center">{copy.recovery_cta}</button>;

  switch (screen.view) {
    case "working":
      return (
        <Card title={copy.pending_title} body={copy.pending_body} busy>
          <span aria-hidden className="size-6 animate-spin rounded-full border-2 border-line border-t-accent" />
        </Card>
      );
    case "choose":
      return (
        <Card title={copy.decision_title} body={copy.decision_body}>
          {button(copy.existing_cta, () => void run(atumPost("decision", { action: "existing" })), true)}
          {screen.signup ? button(copy.create_cta, () => void run(atumPost("decision", { action: "create" }))) : null}
          <button type="button" onClick={() => void run(atumPost("decision", { action: "cancel" }))} className="text-link justify-center">{copy.cancel_cta}</button>
          {screen.signup ? <p className="mt-3 border-t border-line pt-4 text-[13px] leading-relaxed text-ink-2" data-testid="atum-consent">{consentNotice}</p> : null}
        </Card>
      );
    case "slow":
      return (
        <Card title={copy.slow_title} body={copy.slow_body}>
          {button(copy.check_cta, () => void run(atumPost("status")), true)}
          {otherSignIn}
        </Card>
      );
    case "recover":
      return (
        <Card title={copy.recovery_title} body={copy.recovery_body}>
          <form onSubmit={redeem} noValidate>
            <label htmlFor="atum-code" className="block text-sm font-medium">{copy.recovery_label}</label>
            <input
              id="atum-code" value={code} onChange={(e) => setCode(e.target.value)} autoComplete="off" autoCapitalize="characters" spellCheck={false}
              maxLength={40} aria-invalid={Boolean(codeError)} aria-describedby={codeError ? "atum-code-error" : undefined} className="field mt-1.5 font-mono"
            />
            {codeError ? <p id="atum-code-error" role="alert" className="mt-3 text-[15px] text-warn">{codeError}</p> : null}
            <button type="submit" disabled={!code.trim()} className="btn btn-primary mt-4 min-h-12 w-full">{copy.recovery_submit_cta}</button>
          </form>
          {otherSignIn}
        </Card>
      );
    case "message": {
      const { title, body } = copy.messages[screen.code];
      return (
        <Card title={title} body={body} alert>
          {screen.code === "unlinked" ? (
            <>
              {button(copy.reconnect_cta, () => void run(atumPost("decision", { action: "existing" })), true)}
              {useCode}
            </>
          ) : screen.code === "account_already_linked" ? (
            <a href={accountPath} className="btn btn-primary min-h-12 w-full">{copy.account_cta}</a>
          ) : (
            <>
              {loginEnabled && ["expired", "cancelled", "unavailable"].includes(screen.code) ? button(copy.retry_cta, retry, true) : null}
              {otherSignIn}
              {signedIn ? null : useCode}
            </>
          )}
        </Card>
      );
    }
  }
}

function Card({ title, body, busy = false, alert = false, children }: { title: string; body: string; busy?: boolean; alert?: boolean; children: ReactNode }) {
  return (
    <section aria-labelledby="atum-title" aria-busy={busy} className="mx-auto w-full max-w-[440px] rounded-xl border border-line bg-paper p-6 sm:p-8" data-testid="atum-card">
      <div role={alert ? "alert" : "status"}>
        <h1 id="atum-title" className="font-display text-[28px] leading-tight font-semibold">{title}</h1>
        <p className="mt-2 leading-relaxed text-ink-2">{body}</p>
      </div>
      <div className="mt-7 flex flex-col gap-3">{children}</div>
    </section>
  );
}
