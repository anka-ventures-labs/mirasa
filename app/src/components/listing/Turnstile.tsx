"use client";

/**
 * Cloudflare Turnstile slot. Loads the challenge script only when the form is first
 * focused/opened (`active`), renders explicitly, and reports the token. With no site
 * key configured (local/dev) it renders nothing and reports `null`; A5's server
 * routes enforce Turnstile and answer 403 when it is required.
 */
import { useEffect, useRef, useState } from "react";

type TurnstileApi = {
  render: (el: HTMLElement, opts: Record<string, unknown>) => string;
  reset: (id?: string) => void;
  remove: (id: string) => void;
};

declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SCRIPT_SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let scriptPromise: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  if (scriptPromise) return scriptPromise;
  scriptPromise = new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SCRIPT_SRC;
    s.async = true;
    s.defer = true;
    s.onload = () => resolve();
    s.onerror = () => {
      scriptPromise = null;
      reject(new Error("turnstile_load_failed"));
    };
    document.head.appendChild(s);
  });
  return scriptPromise;
}

export function TurnstileSlot({
  siteKey,
  action,
  active,
  locale,
  loadingLabel,
  resetSignal,
  onToken,
}: {
  siteKey: string;
  action: string;
  active: boolean;
  locale: "vi" | "en";
  loadingLabel: string;
  resetSignal: number;
  onToken: (token: string | null) => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const widgetId = useRef<string | null>(null);
  const [loading, setLoading] = useState(false);
  const onTokenRef = useRef(onToken);
  onTokenRef.current = onToken;

  useEffect(() => {
    if (!siteKey || !active || widgetId.current) return;
    let cancelled = false;
    setLoading(true);
    loadScript()
      .then(() => {
        if (cancelled || !ref.current || !window.turnstile) return;
        widgetId.current = window.turnstile.render(ref.current, {
          sitekey: siteKey,
          action,
          language: locale,
          appearance: "interaction-only",
          callback: (token: string) => onTokenRef.current(token),
          "expired-callback": () => onTokenRef.current(null),
          "error-callback": () => onTokenRef.current(null),
        });
      })
      .catch(() => onTokenRef.current(null))
      .finally(() => !cancelled && setLoading(false));
    return () => {
      cancelled = true;
    };
  }, [siteKey, active, action, locale]);

  useEffect(() => {
    if (resetSignal && widgetId.current && window.turnstile) {
      window.turnstile.reset(widgetId.current);
      onTokenRef.current(null);
    }
  }, [resetSignal]);

  useEffect(
    () => () => {
      if (widgetId.current && window.turnstile) window.turnstile.remove(widgetId.current);
      widgetId.current = null;
    },
    [],
  );

  if (!siteKey) return null;
  return (
    <div className="min-h-0" data-testid="turnstile-slot">
      <div ref={ref} />
      {loading ? <p className="text-xs text-ink-3" role="status">{loadingLabel}</p> : null}
    </div>
  );
}
