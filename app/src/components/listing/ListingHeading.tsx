/** Title block: breadcrumb, headline, status, plan verification stamp, update date. */
import type { PageModel } from "@/lib/listings/page-model";

export function PlanStamp({ stamp, sourceLabel }: { stamp: PageModel["planStamp"]; sourceLabel: string }) {
  const verified = stamp.status === "verified";
  return (
    <p className={`flex items-start gap-2 text-[15px] leading-snug ${verified ? "text-ok" : "text-warn"}`} data-plan-status={stamp.status} title={stamp.tooltip}>
      <svg aria-hidden viewBox="0 0 24 24" className="mt-px size-5 shrink-0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
        {verified ? <path d="M4 4h16v16H4zM8 12.5l2.8 2.8L16.5 9" /> : <path d="M4 4h16v16H4zM4 11h7V4M11 15v5" strokeDasharray="3 2.5" />}
      </svg>
      <span>
        <span className="font-semibold">{stamp.label}</span>
        {stamp.source ? <span className="block text-sm text-ink-3">{sourceLabel}: {stamp.source}</span> : null}
      </span>
    </p>
  );
}

export function ListingHeading({ page, planSourceLabel }: { page: PageModel; planSourceLabel: string }) {
  return (
    <div data-testid="listing-heading">
      {page.breadcrumb.length ? (
        <ol className="flex flex-wrap items-center text-sm text-ink-3">
          {page.breadcrumb.map((b, i) => (
            <li key={b} className="flex items-center">
              {i ? <span aria-hidden className="mx-1.5 text-line-strong">/</span> : null}
              {b}
            </li>
          ))}
        </ol>
      ) : null}
      <h1 id="listing-title" className="mt-1.5 font-display text-[1.75rem] leading-[1.18] font-semibold text-balance sm:mt-2 sm:text-[2.5rem]">
        {page.headline}
      </h1>
      <div className="mt-3 flex flex-wrap items-start gap-x-6 gap-y-2">
        <PlanStamp stamp={page.planStamp} sourceLabel={planSourceLabel} />
        <p className="text-[15px] text-ink-2">
          <span className="font-semibold text-ink">{page.status}</span>
          {page.updated ? <span className="block text-sm text-ink-3">{page.updated}</span> : null}
        </p>
      </div>
    </div>
  );
}

export function KeyFacts({ page, label }: { page: PageModel; label: string }) {
  if (!page.keyFacts.length) return null;
  return (
    <ul aria-label={label} className="grid grid-cols-2 border-y border-line sm:flex" data-testid="key-facts">
      {page.keyFacts.map((k, i) => (
        <li
          key={k.key}
          data-fact={k.key}
          className={`flex min-h-12 flex-col justify-center py-2 sm:flex-1 sm:py-4 sm:pr-4 ${i > 1 ? "border-t border-line sm:border-t-0" : ""} ${i % 2 ? "border-l border-line pl-4" : "sm:[&:not(:first-child)]:border-l sm:[&:not(:first-child)]:border-line sm:[&:not(:first-child)]:pl-4"}`}
        >
          <span className="text-[17px] leading-snug font-semibold">{k.value}</span>
          {k.note ? <span className="text-sm text-ink-3">{k.note}</span> : null}
        </li>
      ))}
    </ul>
  );
}
