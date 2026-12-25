/** Header + main + footer. Every public and signed-in page renders inside this shell. */
import type { ReactNode } from "react";
import type { CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { SiteFooter } from "./SiteFooter";
import { SiteHeader } from "./SiteHeader";

export function SiteShell({
  locale,
  copy,
  localeHref,
  supplyHref,
  stickyHeader,
  actionBarSpace,
  mainClassName = "mx-auto w-full max-w-[75rem] px-4 pt-8 pb-20 sm:px-6 sm:pt-12",
  children,
}: {
  locale: Locale;
  copy: CopyDictionary;
  localeHref: (target: Locale) => string;
  supplyHref?: string;
  stickyHeader?: boolean;
  actionBarSpace?: boolean;
  mainClassName?: string;
  children: ReactNode;
}) {
  return (
    <div lang={locale} className="flex min-h-dvh flex-col bg-paper text-ink">
      <SiteHeader locale={locale} copy={copy} localeHref={localeHref} supplyHref={supplyHref} sticky={stickyHeader} />
      <main className={`flex-1 ${mainClassName}`}>{children}</main>
      <SiteFooter locale={locale} copy={copy} supplyHref={supplyHref} actionBarSpace={actionBarSpace} />
    </div>
  );
}
