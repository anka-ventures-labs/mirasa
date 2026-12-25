import type { Metadata } from "next";
import { headers } from "next/headers";
import { SiteShell } from "@/components/site/SiteShell";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { LOCALE_HEADER, localizedPath } from "@/lib/site/locale";

export const metadata: Metadata = { robots: { index: false, follow: false } };

export default async function NotFound() {
  const locale = resolveLocale((await headers()).get(LOCALE_HEADER));
  const copy = getCopy(locale);
  const N = copy.site.not_found;
  return (
    <SiteShell locale={locale} copy={copy} localeHref={(l) => localizedPath("/", l)} mainClassName="mx-auto grid w-full max-w-[75rem] content-center px-4 py-16 sm:px-6">
      <div className="max-w-xl" data-testid="not-found">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/brand/icon.svg" alt="" width={72} height={72} className="size-[72px]" />
        <h1 className="mt-8 font-display text-4xl leading-tight font-semibold text-balance sm:text-5xl">{N.heading}</h1>
        <p className="mt-4 text-lg leading-relaxed text-ink-2">{N.body}</p>
        <div className="mt-8 flex flex-wrap gap-3">
          <a href={localizedPath("/", locale)} className="btn btn-primary">{N.cta_home}</a>
          <a href={localizedPath("/create", locale)} className="btn btn-secondary">{N.cta_list}</a>
        </div>
      </div>
    </SiteShell>
  );
}
