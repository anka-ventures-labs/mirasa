/**
 * The one public header: lockup, rent, buy, how it works, the free-listing entry, VI/EN and the
 * account menu. Server component; it works without JavaScript (the mobile menu is a
 * native `<details>`), and account state arrives only in the browser (`AccountMenu`).
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { localizedPath } from "@/lib/site/locale";
import { AccountMenu } from "./AccountMenu";

export type SiteHeaderProps = {
  locale: Locale;
  copy: CopyDictionary;
  /** This page in the other language. */
  localeHref: (target: Locale) => string;
  /** Free-listing target; defaults to `/create`. */
  supplyHref?: string;
  sticky?: boolean;
};

export function SiteHeader({ locale, copy, localeHref, supplyHref, sticky = false }: SiteHeaderProps) {
  const H = copy.site.header;
  const supply = supplyHref ?? localizedPath("/create", locale);
  const external = /^https?:\/\//i.test(supply) ? { target: "_blank", rel: "noopener noreferrer" } : {};
  const P = copy.portal;
  const links = [
    { label: P.nav_rent, href: localizedPath("/#homes", locale) },
    { label: P.nav_buy, href: localizedPath("/?deal=sale#homes", locale) },
    { label: P.nav_how, href: localizedPath("/#why", locale) },
  ];
  const other: Locale = locale === "vi" ? "en" : "vi";
  const otherName = other === "vi" ? copy.common.locale_vi : copy.common.locale_en;
  const accountCopy = {
    signIn: H.nav_sign_in,
    signOut: H.nav_sign_out,
    account: H.nav_account,
    menuAria: H.account_menu_aria,
    creditsSummary: H.credits_summary,
    pendingAria: H.pending_questions_badge_aria,
  };
  const accountProps = {
    copy: accountCopy,
    signInHref: localizedPath("/signin", locale),
    accountHref: localizedPath("/account", locale),
    homeHref: localizedPath("/", locale),
  };

  return (
    <header
      className={`z-30 border-b border-line bg-paper pt-[env(safe-area-inset-top)] ${sticky ? "sticky top-0" : "relative"}`}
      data-testid="site-header"
    >
      <div className="mx-auto flex h-16 max-w-[75rem] items-center gap-2 px-4 sm:px-6">
        <a href={localizedPath("/", locale)} aria-label={H.brand_aria} className="focus-ring -ml-1 flex h-11 shrink-0 items-center rounded-md px-1">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/lockup-light.svg" alt="" width={112} height={32} className="h-[30px] w-auto sm:h-8" />
        </a>

        <nav aria-label={H.nav_explore} className="ml-6 hidden md:block">
          {links.map((l) => (
            <a key={l.label} href={l.href} className="focus-ring inline-flex h-11 items-center rounded-md px-3 font-semibold hover:text-clay">{l.label}</a>
          ))}
        </nav>

        <div className="ml-auto flex items-center gap-1 sm:gap-2">
          <a href={supply} {...external} className="btn btn-secondary !px-3.5 whitespace-nowrap sm:!px-4" data-testid="top-bar-supply-cta">
            {P.nav_post}
          </a>
          <a
            href={localeHref(other)}
            hrefLang={other}
            lang={other}
            aria-label={otherName}
            title={H.language_toggle_aria}
            className="focus-ring inline-flex h-11 min-w-11 items-center justify-center rounded-md px-2 text-[15px] font-medium text-ink-2 hover:text-ink"
            data-testid="locale-toggle"
          >
            <span className="md:hidden">{other.toUpperCase()}</span>
            <span className="hidden md:inline">{otherName}</span>
          </a>
          <div className="hidden md:block">
            <AccountMenu {...accountProps} variant="menu" />
          </div>
          <details className="group relative md:hidden" data-testid="mobile-menu">
            <summary className="focus-ring -mr-2 grid size-11 cursor-pointer list-none place-items-center rounded-md text-ink">
              <span className="sr-only group-open:hidden">{H.menu_open_aria}</span>
              <span className="sr-only hidden group-open:inline">{H.menu_close_aria}</span>
              <svg aria-hidden viewBox="0 0 24 24" className="size-6 group-open:hidden" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M4 8h16M4 16h16" /></svg>
              <svg aria-hidden viewBox="0 0 24 24" className="hidden size-6 group-open:block" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
            </summary>
            <nav aria-label={H.nav_explore} className="absolute top-[52px] right-[-0.5rem] w-64 rounded-xl border border-line bg-paper p-2 shadow-[0_12px_32px_rgb(43_28_22/0.14)]">
              {links.map((l) => (
                <a key={l.label} href={l.href} className="focus-ring flex min-h-12 items-center rounded-lg px-3 text-base font-medium hover:bg-paper-2">{l.label}</a>
              ))}
              <a href={supply} {...external} className="focus-ring flex min-h-12 items-center rounded-lg px-3 text-base font-medium hover:bg-paper-2">{P.nav_post}</a>
              <AccountMenu {...accountProps} variant="list" />
            </nav>
          </details>
        </div>
      </div>
    </header>
  );
}
