"use client";

/**
 * Account entry in the header. The server always renders the signed-out link; the pill,
 * pending-question count and credits appear only after the browser has asked for its own
 * session, so public HTML carries no account state.
 */
import { interpolate } from "@/lib/listings/interpolate";
import { isSignedIn, pendingQuestions, signOut, useAccountSession } from "./use-account-session";

export type AccountMenuProps = {
  copy: {
    signIn: string;
    signOut: string;
    account: string;
    menuAria: string;
    creditsSummary: string;
    pendingAria: string;
  };
  signInHref: string;
  accountHref: string;
  homeHref: string;
  /** `menu` is the desktop pill with a dropdown; `list` is rows inside the mobile menu. */
  variant: "menu" | "list";
};

const ROW = "focus-ring flex min-h-12 w-full items-center gap-2 rounded-lg px-3 text-left text-base font-medium hover:bg-paper-2";

export function AccountMenu({ copy, signInHref, accountHref, homeHref, variant }: AccountMenuProps) {
  const session = useAccountSession();
  const summary = session?.kind === "signed_in" ? session.summary : null;
  const pending = summary ? pendingQuestions(summary) : 0;

  if (!isSignedIn(session)) {
    return variant === "menu" ? (
      <a href={signInHref} className="focus-ring inline-flex h-11 items-center rounded-md px-2 text-[15px] font-medium text-ink-2 hover:text-ink" data-testid="header-signin">
        {copy.signIn}
      </a>
    ) : (
      <a href={signInHref} className={ROW}>{copy.signIn}</a>
    );
  }

  const badge = pending ? (
    <span className="grid h-5 min-w-5 place-items-center rounded-full bg-accent px-1.5 text-xs font-semibold text-paper tabular-nums">
      <span aria-hidden>{pending}</span>
      <span className="sr-only">{interpolate(copy.pendingAria, { count: pending })}</span>
    </span>
  ) : null;

  const rows = (
    <>
      <a href={accountHref} className={ROW}>
        {copy.account}
        {badge}
      </a>
      {summary ? (
        <p className="px-3 pb-2 text-sm text-ink-3">
          {interpolate(copy.creditsSummary, { tours: summary.balances.tour_credit.available, mira: summary.chat.available })}
        </p>
      ) : null}
      <button type="button" onClick={() => void signOut(homeHref)} className={`${ROW} cursor-pointer border-t border-line`}>
        {copy.signOut}
      </button>
    </>
  );
  if (variant === "list") return rows;

  return (
    <details className="relative" data-testid="account-menu">
      <summary aria-label={copy.menuAria} className="focus-ring flex h-11 cursor-pointer list-none items-center gap-2 rounded-full border border-line bg-paper pr-3.5 pl-1.5 text-[15px] font-medium hover:bg-paper-2">
        <span aria-hidden className="grid size-8 place-items-center rounded-full bg-walnut text-lamp">
          <svg viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round"><circle cx="12" cy="8" r="3.6" /><path d="M5 20c.8-3.8 3.6-5.6 7-5.6s6.2 1.8 7 5.6" /></svg>
        </span>
        {copy.account}
        {badge}
      </summary>
      <div className="absolute top-[52px] right-0 w-64 rounded-xl border border-line bg-paper p-2 shadow-[0_12px_32px_rgb(43_28_22/0.14)]">{rows}</div>
    </details>
  );
}
