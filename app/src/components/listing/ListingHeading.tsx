/** Title block, and the strip of key numbers under it: price, area, bedrooms, floor. */
import type { ReactNode } from "react";
import type { CopyDictionary } from "@/lib/listings/copy";
import type { PageModel } from "@/lib/listings/page-model";
import { splitFeeNote } from "./PriceRail";

export function CheckBadge({ children, title }: { children: ReactNode; title?: string }) {
  return (
    <span title={title} className="inline-flex items-center gap-1.5 rounded-md bg-ok/10 px-2 py-1 text-sm font-semibold text-ok">
      <svg aria-hidden viewBox="0 0 24 24" className="size-4 shrink-0" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><path d="m5 12.500 4.500 4.500L19 7.500" /></svg>
      {children}
    </span>
  );
}

export function PlanStamp({ stamp, sourceLabel }: { stamp: PageModel["planStamp"]; sourceLabel: string }) {
  const verified = stamp.status === "verified";
  return (
    <span data-plan-status={stamp.status} className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      {verified ? (
        <CheckBadge title={stamp.tooltip}>{stamp.label}</CheckBadge>
      ) : (
        <span title={stamp.tooltip} className="rounded-md bg-warn/10 px-2 py-1 text-sm font-semibold text-warn">{stamp.label}</span>
      )}
      {stamp.source ? <span className="text-sm text-ink-3">{sourceLabel}: {stamp.source}</span> : null}
    </span>
  );
}

export function Breadcrumb({ items }: { items: Array<{ label: string; href?: string }> }) {
  return (
    <ol className="no-scrollbar flex items-center overflow-x-auto py-3 text-sm whitespace-nowrap text-ink-3">
      {items.map((b, i) => (
        <li key={`${i}-${b.label}`} className="flex items-center">
          {i ? <span aria-hidden className="mx-1.5 text-line-strong">/</span> : null}
          {b.href ? <a href={b.href} className="focus-ring rounded-sm py-1.5 hover:text-ink hover:underline hover:underline-offset-4">{b.label}</a> : b.label}
        </li>
      ))}
    </ol>
  );
}

export function ListingHeading({ page, planSourceLabel }: { page: PageModel; planSourceLabel: string }) {
  return (
    <div data-testid="listing-heading">
      <h1 id="listing-title" className="text-[1.5rem] leading-[1.25] font-bold text-balance sm:text-[1.75rem]">{page.headline}</h1>
      {page.address ? <p className="mt-1.5 text-ink-2">{page.address}</p> : null}
      <div className="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
        <PlanStamp stamp={page.planStamp} sourceLabel={planSourceLabel} />
        <span className="text-sm text-ink-3">{page.updated ?? page.status}</span>
      </div>
    </div>
  );
}

export function KeyFacts({ page, copy, children }: { page: PageModel; copy: CopyDictionary; children?: ReactNode }) {
  const { price } = page;
  const fee = price.fees ? splitFeeNote(price.fees.badge, price.fees.text).lead : null;
  // Beside the price box, which says it in full, the short form would only repeat it.
  const cell = "min-w-0";
  return (
    <div className="border-y border-line pt-4 pb-1" data-testid="key-facts">
      <dl aria-label={copy.listing.sections.facts_title} className="grid grid-cols-2 gap-x-6 gap-y-4 sm:flex sm:flex-wrap sm:justify-between">
        <div className={`${cell} col-span-2`} data-key="list_price">
          <dt className="text-sm text-ink-3">{price.label}</dt>
          <dd>
            <span className="text-xl leading-snug font-bold text-clay">{price.headline ?? price.askLabel}{price.suffix}</span>
            {fee ? <span className={`block max-w-[15rem] text-sm leading-snug lg:hidden ${price.fees!.state === "confirmed" ? "text-ok" : "text-warn"}`}>{fee}</span> : null}
          </dd>
        </div>
        {page.keyFacts.map((k) => (
          <div key={k.key} className={cell} data-key={k.key}>
            <dt className="text-sm text-ink-3">{k.label}</dt>
            <dd>
              <span className="text-xl leading-snug font-bold">{k.value}</span>
              {k.note ? <span className="block text-sm text-ink-3">{k.note}</span> : null}
            </dd>
          </div>
        ))}
      </dl>
      {children ? <div className="mt-2 flex flex-wrap items-center gap-x-6 text-[15px]">{children}</div> : null}
    </div>
  );
}
