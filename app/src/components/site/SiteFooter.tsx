/**
 * Shared footer. Operator identity is the locked alias only (`site.footer.*`): brand,
 * platform, support mailbox and city. Never add a person, company or street address here.
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { localizedPath } from "@/lib/site/locale";

export function SiteFooter({
  locale,
  copy,
  supplyHref,
  /** Room for a fixed mobile action bar. */
  actionBarSpace = false,
}: {
  locale: Locale;
  copy: CopyDictionary;
  supplyHref?: string;
  actionBarSpace?: boolean;
}) {
  const F = copy.site.footer;
  const at = (path: string) => localizedPath(path, locale);
  const columns: Array<{ title: string; links: Array<{ label: string; href: string }> }> = [
    {
      title: F.col_explore,
      links: [
        { label: F.link_explore, href: at("/#homes") },
        { label: F.link_how_mira_works, href: at("/#mira") },
      ],
    },
    {
      title: F.col_owners,
      links: [
        { label: F.link_list_free, href: supplyHref ?? at("/create") },
        { label: F.link_how_it_works, href: at("/#list-your-property") },
        { label: F.link_account, href: at("/account") },
      ],
    },
    {
      title: F.col_company,
      links: [
        { label: F.link_privacy, href: at("/privacy") },
        { label: F.link_terms, href: at("/terms") },
        { label: F.link_support, href: `mailto:${F.support_email}` },
      ],
    },
  ];
  return (
    <footer className="border-t border-line bg-paper-2" data-testid="site-footer">
      <div className="mx-auto grid max-w-[75rem] gap-x-8 gap-y-8 px-4 pt-12 pb-8 sm:px-6 md:grid-cols-[1.4fr_2fr]">
        <div>
          <a href={at("/")} aria-label={copy.site.header.brand_aria} className="focus-ring inline-flex min-h-11 items-center rounded-md">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src="/brand/lockup-light.svg" alt="" width={126} height={36} className="h-9 w-auto" loading="lazy" />
          </a>
          <p className="mt-3 max-w-[34ch] text-[15px] leading-relaxed text-ink-2">{F.tagline}</p>
        </div>
        <div className="grid grid-cols-2 gap-x-6 gap-y-8 sm:grid-cols-3">
          {columns.map((c) => (
            <nav key={c.title} aria-label={c.title}>
              <p className="text-sm font-semibold">{c.title}</p>
              <ul className="mt-1.5">
                {c.links.map((l) => (
                  <li key={l.label}>
                    <a href={l.href} className="focus-ring inline-flex min-h-11 min-w-11 items-center rounded-md text-[15px] text-ink-2 hover:text-ink hover:underline hover:underline-offset-4">
                      {l.label}
                    </a>
                  </li>
                ))}
              </ul>
            </nav>
          ))}
        </div>
      </div>
      <div className={`mx-auto max-w-[75rem] px-4 sm:px-6 ${actionBarSpace ? "pb-28 lg:pb-8" : "pb-[max(2rem,env(safe-area-inset-bottom))]"}`}>
        <div className="flex flex-col gap-x-6 gap-y-1.5 border-t border-line pt-5 text-sm text-ink-3 sm:flex-row sm:flex-wrap sm:justify-between">
          <p>{F.copyright}</p>
          <p>{F.platform_note}</p>
          <p>{F.location}</p>
          <a href={`mailto:${F.support_email}`} className="focus-ring -my-3 inline-flex min-h-11 items-center rounded-md hover:text-ink hover:underline">{F.support_email}</a>
        </div>
      </div>
    </footer>
  );
}
