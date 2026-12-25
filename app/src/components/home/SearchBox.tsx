/** The search box: a plain GET form, so it works without scripts and every search is a link. */
import { searchOptions, searchParams, type Deal, type SearchQuery } from "@/lib/listings/search";
import type { CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { localizedPath } from "@/lib/site/locale";

export function homeHref(query: string, locale: Locale): string {
  return localizedPath(`/${query ? `?${query}` : ""}#homes`, locale);
}

function Select({ name, label, any, options, value }: { name: string; label: string; any: string; options: Array<{ value: string; label: string }>; value: string }) {
  return (
    <label className="block min-w-0">
      <span className="sr-only">{label}</span>
      <span className="relative block">
        <select name={name} defaultValue={value} className="field cursor-pointer appearance-none truncate !pr-9">
          <option value="">{value ? any : label}</option>
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
        <svg aria-hidden viewBox="0 0 24 24" className="pointer-events-none absolute top-1/2 right-3 size-4 -translate-y-1/2 text-ink-3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
      </span>
    </label>
  );
}

export function SearchBox({ search, locale, copy, referral }: { search: SearchQuery; locale: Locale; copy: CopyDictionary; referral: string | null }) {
  const P = copy.portal;
  const options = searchOptions(search.deal, P, copy.listing.fact_states.property_sub_type_labels);
  const tabs: Array<[Deal, string]> = [["rent", P.search_tab_rent], ["sale", P.search_tab_buy]];
  // Prices of rent and sale have nothing in common, so changing between them drops the price.
  const tabHref = (deal: Deal) => homeHref(searchParams(search, deal === search.deal ? {} : { deal, price: "" }), locale);
  return (
    <form action="/#homes" method="get" role="search" aria-label={P.search_button} className="rounded-xl border border-line bg-paper px-4 pb-4 shadow-[0_8px_28px_rgb(43_28_22/0.14)] sm:px-5" data-testid="search-box">
      <div className="flex gap-6">
        {tabs.map(([deal, label]) => (
          <a key={deal} href={tabHref(deal)} aria-current={deal === search.deal ? "true" : undefined} className={`focus-ring flex min-h-12 items-center border-b-[3px] px-0.5 font-bold ${deal === search.deal ? "border-clay text-ink" : "border-transparent text-ink-3 hover:text-ink"}`} data-deal={deal}>
            {label}
          </a>
        ))}
      </div>
      {search.deal === "sale" ? <input type="hidden" name="deal" value="sale" /> : null}
      {search.sort !== "newest" ? <input type="hidden" name="sort" value={search.sort} /> : null}
      {locale === "en" ? <input type="hidden" name="lang" value="en" /> : null}
      {referral ? <input type="hidden" name="ref" value={referral} /> : null}
      <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-[2.1fr_1.15fr_1fr_1fr_1fr_auto]">
        <label className="relative col-span-2 block lg:col-span-1">
          <span className="sr-only">{P.search_place_placeholder}</span>
          <svg aria-hidden viewBox="0 0 24 24" className="pointer-events-none absolute top-1/2 left-3 size-5 -translate-y-1/2 text-ink-3" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M12 21s7-6.200 7-11a7 7 0 1 0-14 0c0 4.800 7 11 7 11z" /><circle cx="12" cy="10" r="2.500" /></svg>
          <input name="q" type="search" defaultValue={search.q} maxLength={80} autoComplete="off" placeholder={P.search_place_placeholder} className="field text-ellipsis !pl-10" />
        </label>
        <Select name="type" label={P.search_type} any={P.any_type} options={options.type} value={search.type} />
        <Select name="price" label={P.search_price} any={P.any_price} options={options.price} value={search.price} />
        <Select name="area" label={P.search_area} any={P.any_area} options={options.area} value={search.area} />
        <Select name="beds" label={P.search_beds} any={P.any_beds} options={options.beds} value={search.beds} />
        <button type="submit" className="btn btn-primary col-span-2 min-h-12 !px-7 text-base lg:col-span-1">{P.search_button}</button>
      </div>
      <label className="mt-2 inline-flex min-h-11 cursor-pointer items-center gap-2.5 font-medium">
        <input type="checkbox" name="tour" value="1" defaultChecked={search.tour} className="size-5 accent-[var(--color-clay)]" />
        {P.search_only_3d}
      </label>
    </form>
  );
}
