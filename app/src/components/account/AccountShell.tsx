import type { ReactNode } from "react";
import { SiteShell } from "@/components/site/SiteShell";
import { getCopy } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";

/** Shared site chrome for sign-in, account, create, intake and owner-reply pages. */
export function AccountShell({
  locale,
  localeHref,
  supplyHref,
  children,
}: {
  locale: Locale;
  /** Same page in the other locale. */
  localeHref: (target: Locale) => string;
  supplyHref?: string;
  children: ReactNode;
}) {
  return (
    <SiteShell locale={locale} copy={getCopy(locale)} localeHref={localeHref} supplyHref={supplyHref} mainClassName="mx-auto w-full max-w-5xl px-4 pt-8 pb-20 sm:px-6 sm:pt-12">
      {children}
    </SiteShell>
  );
}
