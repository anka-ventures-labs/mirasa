/** Quick filters beside the results: one tap each, tap again to undo. */
import { searchOptions, searchParams, type Option, type SearchQuery } from "@/lib/listings/search";
import type { CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { homeHref } from "./SearchBox";

export function FilterLinks({ search, locale, copy }: { search: SearchQuery; locale: Locale; copy: CopyDictionary }) {
  const P = copy.portal;
  const options = searchOptions(search.deal, P, copy.listing.fact_states.property_sub_type_labels);
  const groups: Array<["price" | "area" | "beds", string, Option[]]> = [
    ["price", P.side_price_title, options.price],
    ["area", P.side_area_title, options.area],
    ["beds", P.side_beds_title, options.beds],
  ];
  return (
    <aside className="hidden space-y-4 lg:block" data-testid="filter-links">
      {groups.map(([key, title, list]) => (
        <nav key={key} aria-label={title} className="rounded-xl border border-line px-4 pt-3.5 pb-2">
          <p className="font-bold">{title}</p>
          <ul className="mt-1">
            {list.map((o) => {
              const on = search[key] === o.value;
              return (
                <li key={o.value}>
                  <a href={homeHref(searchParams(search, { [key]: on ? "" : o.value }), locale)} aria-current={on ? "true" : undefined} rel="nofollow" className={`focus-ring flex min-h-9 items-center justify-between rounded text-[15px] ${on ? "font-bold text-clay" : "text-ink-2 hover:text-clay"}`}>
                    {o.label}
                    {on ? <span aria-hidden>×</span> : null}
                  </a>
                </li>
              );
            })}
          </ul>
        </nav>
      ))}
    </aside>
  );
}
