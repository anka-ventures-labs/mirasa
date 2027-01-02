"use client";

/**
 * Sign-in card (B2, plan §3.1/§3.3). Google first, email OTP second (Turnstile on
 * the send step), both through the allowlisted Better Auth endpoints. After a
 * verified session exists the card runs the verified-session bridge
 * (`POST /api/account/complete-signup`) and returns the visitor to `next`, where a
 * saved Mira draft is waiting in `sessionStorage`.
 *
 * Every visible string is passed in from `contracts/copy.json`.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { TurnstileSlot } from "@/components/listing/Turnstile";
import { completeAccountSignup, getAccountSession } from "@/lib/listings/client-api";
import type { CopyDictionary } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import { openAtum } from "./atum-client";
import { AtumMark } from "./AtumMark";

type SigninCopy = CopyDictionary["auth_account"]["signin"];
type CommonCopy = CopyDictionary["common"];

export type SignInCardProps = {
  locale: Locale;
  /** Safe same-origin path to return to. */
  next: string;
  googleEnabled: boolean;
  /** "Continue with Atum". `connect`: this sign-in finishes connecting an Atum account. */
  atum: { enabled: boolean; recoveryOnly: boolean; connect: boolean; copy: CopyDictionary["auth_account"]["atum"] };
  turnstileSiteKey: string;
  turnstileAction: string;
  /** A verified session already exists (e.g. back from Google): just complete. */
  alreadySignedIn: boolean;
  /** First-touch code already bound in the signed cookie. */
  boundReferralCode: string | null;
  /** `?ref=` code to capture on mount (first touch only; never overwrites). */
  captureReferralCode: string | null;
  /** Why this visitor is signing in (listing chat, new listing or account). */
  subtitle: string;
  /** Sign-in is limited to invited people during the pilot. */
  inviteOnly: boolean;
  legal: { privacy: string; terms: string };
  /** Google returned with an error. */
  providerError: boolean;
  copy: {
    signin: SigninCopy;
    common: Pick<CommonCopy, "loading" | "unknown_error" | "network_error" | "rate_limited" | "retry">;
    consentNotice?: string;
    turnstileLoading: string;
  };
};

type Phase = "email" | "sending" | "otp" | "verifying" | "completing" | "atum";

const IN_APP_BROWSER = /FBAN|FBAV|FB_IAB|Instagram|Zalo|TikTok|musical_ly|Line\/|KAKAOTALK|; wv\)/i;

async function authPost(path: string, body: unknown, captcha?: string | null): Promise<Response> {
  return fetch(`/api/auth${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(captcha ? { "x-captcha-response": captcha } : {}),
    },
    body: JSON.stringify(body),
    credentials: "same-origin",
    cache: "no-store",
  });
}

async function errorCode(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { code?: unknown; error?: unknown };
    return String(body.code ?? body.error ?? "");
  } catch {
    return "";
  }
}

export function SignInCard({
  locale,
  next,
  googleEnabled,
  atum,
  turnstileSiteKey,
  turnstileAction,
  alreadySignedIn,
  boundReferralCode,
  captureReferralCode,
  providerError,
  subtitle,
  inviteOnly,
  legal,
  copy,
}: SignInCardProps) {
  const S = copy.signin;
  const [phase, setPhase] = useState<Phase>(alreadySignedIn ? "completing" : "email");
  const [email, setEmail] = useState("");
  const [otp, setOtp] = useState("");
  const [error, setError] = useState<string | null>(providerError ? copy.common.unknown_error : null);
  const [completeFailed, setCompleteFailed] = useState(false);
  const [captcha, setCaptcha] = useState<string | null>(null);
  const [captchaReset, setCaptchaReset] = useState(0);
  const [turnstileActive, setTurnstileActive] = useState(false);
  const [referral, setReferral] = useState<string | null>(boundReferralCode);
  const [inApp, setInApp] = useState(false);
  const otpRef = useRef<HTMLInputElement>(null);
  const emailRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    setInApp(IN_APP_BROWSER.test(navigator.userAgent));
  }, []);

  // `?ref=CODE` on the sign-in URL: record the first touch (server keeps an existing one).
  useEffect(() => {
    if (!captureReferralCode || boundReferralCode) return;
    let cancelled = false;
    void fetch("/api/referral/capture", {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify({ code: captureReferralCode }),
      credentials: "same-origin",
      cache: "no-store",
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((body: { code?: unknown } | null) => {
        if (!cancelled && body && typeof body.code === "string") setReferral(body.code);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [captureReferralCode, boundReferralCode]);

  const finish = useCallback(async () => {
    setPhase("completing");
    setCompleteFailed(false);
    const outcome = await completeAccountSignup(locale);
    // A recovery session can belong to an already verified account whose
    // Atum identity was disconnected. It cannot run signup again.
    const alreadyVerified = outcome.kind === "refused" && outcome.code === "not_verified"
      && (await getAccountSession()).kind === "signed_in";
    if (outcome.kind === "completed" || alreadyVerified) {
      window.location.replace(atum.connect ? `/signin/atum${locale === "en" ? "?lang=en" : ""}` : next);
      return;
    }
    if (outcome.kind === "unauthenticated") {
      setPhase("email");
      return;
    }
    setError(outcome.kind === "rate_limited" ? copy.common.rate_limited : copy.common.unknown_error);
    setCompleteFailed(true);
  }, [locale, next, atum.connect, copy.common.rate_limited, copy.common.unknown_error]);

  useEffect(() => {
    if (alreadySignedIn) void finish();
  }, [alreadySignedIn, finish]);

  useEffect(() => {
    if (phase === "otp") otpRef.current?.focus();
  }, [phase]);

  const sendCode = async (e?: FormEvent) => {
    e?.preventDefault();
    const address = email.trim();
    if (!address) {
      setError(S.email_required_error);
      emailRef.current?.focus();
      return;
    }
    if (turnstileSiteKey && !captcha) {
      setTurnstileActive(true);
      setError(S.turnstile_error);
      return;
    }
    setError(null);
    setPhase("sending");
    try {
      const res = await authPost("/email-otp/send-verification-otp", { email: address, type: "sign-in" }, captcha);
      if (res.ok) {
        setPhase("otp");
        setOtp("");
      } else {
        const code = await errorCode(res);
        setPhase(phase === "otp" ? "otp" : "email");
        if (/CAPTCHA|MISSING_RESPONSE|VERIFICATION_FAILED/i.test(code)) setError(S.turnstile_error);
        else if (res.status === 429) setError(copy.common.rate_limited);
        else setError(copy.common.unknown_error);
      }
    } catch {
      setPhase(phase === "otp" ? "otp" : "email");
      setError(copy.common.network_error);
    } finally {
      if (turnstileSiteKey) {
        setCaptcha(null);
        setCaptchaReset((n) => n + 1);
      }
    }
  };

  const verifyCode = async (e: FormEvent) => {
    e.preventDefault();
    const code = otp.replace(/\s+/g, "");
    if (!/^\d{6}$/.test(code)) {
      setError(S.otp_invalid_error);
      return;
    }
    setError(null);
    setPhase("verifying");
    try {
      const res = await authPost("/sign-in/email-otp", { email: email.trim(), otp: code });
      if (res.ok) {
        await finish();
        return;
      }
      setPhase("otp");
      setError(res.status === 429 ? copy.common.rate_limited : S.otp_invalid_error);
    } catch {
      setPhase("otp");
      setError(copy.common.network_error);
    }
  };

  const google = async () => {
    setError(null);
    const params = new URLSearchParams({ complete: "1", next });
    const failure = new URLSearchParams({ error: "provider", next });
    for (const query of [params, failure]) {
      if (atum.connect) query.set("atum_connect", "1");
      if (locale === "en") query.set("lang", "en");
    }
    try {
      const res = await authPost("/sign-in/social", {
        provider: "google",
        callbackURL: `/signin?${params.toString()}`,
        errorCallbackURL: `/signin?${failure.toString()}`,
      });
      const body = (await res.json().catch(() => null)) as { url?: unknown } | null;
      if (res.ok && body && typeof body.url === "string" && /^https:\/\//.test(body.url)) {
        window.location.assign(body.url);
        return;
      }
      setError(res.status === 429 ? copy.common.rate_limited : copy.common.unknown_error);
    } catch {
      setError(copy.common.network_error);
    }
  };

  const continueWithAtum = async () => {
    setError(null);
    setPhase("atum");
    const step = await openAtum("login", next, locale);
    setError(atum.copy.messages[step.state === "message" ? step.code : "unavailable"].title);
    setPhase("email");
  };

  const busy = phase === "sending" || phase === "verifying" || phase === "completing" || phase === "atum";
  const googleFirst = googleEnabled && !inApp;

  return (
    <section
      aria-labelledby="signin-title"
      aria-busy={busy}
      className="mx-auto w-full max-w-[440px] rounded-xl border border-line bg-paper p-6 sm:p-8"
      data-testid="signin-card"
    >
      <h1 id="signin-title" className="text-center font-display text-[26px] leading-tight font-semibold">
        {S.title}
      </h1>
      <p className="mt-1.5 text-center text-sm leading-relaxed text-ink-2">{subtitle}</p>
      {inviteOnly ? (
        <p className="mt-4 border-l-[3px] border-line-strong py-0.5 pl-3 text-[15px] leading-relaxed text-ink-2" data-testid="signin-invite-only">{S.pilot_restricted_notice}</p>
      ) : null}
      {referral ? (
        <p className="mt-2 text-[15px] text-ink-2" data-testid="signin-referral">
          {S.referral_bound_label}: <code className="font-mono text-ink">{referral}</code>
        </p>
      ) : null}

      {phase === "completing" ? (
        <div className="mt-8" role="status">
          {completeFailed ? (
            <>
              <p className="text-sm text-warn">{error}</p>
              <button type="button" onClick={() => void finish()} className="btn btn-primary mt-4 w-full">
                {copy.common.retry}
              </button>
            </>
          ) : (
            <p className="flex items-center gap-2 text-sm text-ink-2">
              <span aria-hidden className="size-4 animate-spin rounded-full border-2 border-line border-t-accent" />
              {copy.common.loading}
            </p>
          )}
        </div>
      ) : (
        <>
          {googleFirst || (atum.enabled && !atum.connect && !inApp) ? (
            <>
              <div className="mt-6 grid gap-2.5">
                {googleFirst ? (
                  <button type="button" onClick={() => void google()} disabled={busy} className="btn btn-secondary min-h-12 w-full" data-testid="signin-google">
                    <svg aria-hidden viewBox="0 0 24 24" className="size-5">
                      <path fill="#4285F4" d="M23.5 12.3c0-.8-.1-1.6-.2-2.3H12v4.4h6.5a5.6 5.6 0 0 1-2.4 3.6v3h3.9c2.2-2.1 3.5-5.1 3.5-8.7z" />
                      <path fill="#34A853" d="M12 24c3.2 0 6-1.1 8-2.9l-3.9-3c-1.1.7-2.5 1.2-4.1 1.2-3.1 0-5.8-2.1-6.7-5H1.3v3.1A12 12 0 0 0 12 24z" />
                      <path fill="#FBBC05" d="M5.3 14.3a7.2 7.2 0 0 1 0-4.6V6.6H1.3a12 12 0 0 0 0 10.8l4-3.1z" />
                      <path fill="#EA4335" d="M12 4.8c1.8 0 3.3.6 4.6 1.8l3.4-3.4A12 12 0 0 0 1.3 6.6l4 3.1c.9-2.9 3.6-4.9 6.7-4.9z" />
                    </svg>
                    {S.google_cta}
                  </button>
                ) : null}
                {atum.enabled && !atum.connect && !inApp ? (
                  <button type="button" onClick={() => void continueWithAtum()} disabled={busy} className="btn btn-secondary min-h-12 w-full" data-testid="signin-atum">
                    <AtumMark tone="dark" />
                    {phase === "atum" ? atum.copy.opening : atum.copy.cta}
                  </button>
                ) : null}
              </div>
              <div className="my-5 flex items-center gap-3 text-xs text-ink-3" aria-hidden>
                <span className="h-px flex-1 bg-line" />
                <span>{locale === "en" ? "or" : "hoặc"}</span>
                <span className="h-px flex-1 bg-line" />
              </div>
            </>
          ) : null}

          {phase === "otp" || phase === "verifying" ? (
            <form onSubmit={verifyCode} className="mt-4" noValidate>
              <p className="text-sm leading-relaxed text-ink-2" role="status">
                {interpolate(S.otp_sent_notice, { email: email.trim() })}
              </p>
              <label htmlFor="signin-otp" className="mt-4 block text-sm font-medium">
                {S.otp_label}
              </label>
              <input
                ref={otpRef}
                id="signin-otp"
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/[^\d\s]/g, "").slice(0, 8))}
                inputMode="numeric"
                autoComplete="one-time-code"
                pattern="\d{6}"
                maxLength={8}
                placeholder={S.otp_placeholder}
                aria-invalid={Boolean(error)}
                aria-describedby="signin-otp-note"
                disabled={phase === "verifying"}
                className="field mt-1.5 text-center font-mono text-xl"
                data-testid="signin-otp"
              />
              <p id="signin-otp-note" className="mt-1.5 text-xs text-ink-3">{S.otp_expiry_note}</p>
              <button type="submit" disabled={busy || otp.replace(/\s+/g, "").length < 6} className="btn btn-primary mt-4 w-full">
                {phase === "verifying" ? copy.common.loading : S.verify_otp_cta}
              </button>
              <button
                type="button"
                onClick={() => void sendCode()}
                disabled={busy}
                className="text-link mt-2 w-full justify-center disabled:opacity-60"
              >
                {S.resend_otp_cta}
              </button>
            </form>
          ) : (
            <form onSubmit={sendCode} className={googleFirst || (atum.enabled && !atum.connect && !inApp) ? "" : "mt-6"} noValidate>
              <label htmlFor="signin-email" className="block text-sm font-medium">
                {S.email_label}
              </label>
              <input
                ref={emailRef}
                id="signin-email"
                type="email"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                onFocus={() => setTurnstileActive(true)}
                autoComplete="email"
                inputMode="email"
                autoCapitalize="none"
                spellCheck={false}
                required
                maxLength={254}
                placeholder={S.email_placeholder}
                aria-invalid={Boolean(error)}
                disabled={phase === "sending"}
                className="field mt-1.5"
                data-testid="signin-email"
              />
              <button
                type="submit"
                disabled={busy}
                className="btn btn-primary mt-3 min-h-12 w-full"
                data-testid="signin-send"
              >
                {phase === "sending" ? copy.common.loading : S.send_otp_cta}
              </button>
              {googleEnabled && inApp ? <p className="mt-3 text-xs leading-relaxed text-ink-3">{S.webview_google_hidden_note}</p> : null}
            </form>
          )}

          {atum.recoveryOnly || (atum.enabled && !atum.connect) ? (
            <p className="mt-4 text-center">
              <a href={`/signin/atum?recover=1${locale === "en" ? "&lang=en" : ""}`} className="text-link text-sm" data-testid="signin-atum-recovery">{atum.copy.recovery_cta}</a>
            </p>
          ) : null}

          {/* One widget for both send and resend; the token is single-use. */}
          <div className="mt-3">
            <TurnstileSlot
              siteKey={turnstileSiteKey}
              action={turnstileAction}
              active={turnstileActive}
              locale={locale}
              loadingLabel={copy.turnstileLoading}
              resetSignal={captchaReset}
              onToken={setCaptcha}
            />
          </div>

          {error ? (
            <p className="mt-4 border-l-[3px] border-warn py-1 pl-3 text-[15px] text-warn" role="alert">
              {error}
            </p>
          ) : null}
        </>
      )}

      <p className="mt-7 border-t border-line pt-4 text-[13px] leading-relaxed text-ink-2" data-testid="signin-consent">
        {copy.consentNotice ?? S.consent_notice}
      </p>
      <p className="mt-1 flex flex-wrap gap-x-5 text-sm">
        <a href={legal.privacy} className="text-link">{S.privacy_link_label}</a>
        <a href={legal.terms} className="text-link">{S.terms_link_label}</a>
      </p>
    </section>
  );
}
