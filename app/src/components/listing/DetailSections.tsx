/**
 * The apartment, costs and terms, building and area. Each fact appears in one place, with
 * its value, "not included", "not shown publicly" or a way to ask the owner. Secondary
 * gaps share one disclosure at the end. Server component; readable without JavaScript.
 */
import type { ReactNode } from "react";
import type { CopyDictionary } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { DetailRow, PageModel } from "@/lib/listings/page-model";
import { AskOwnerButton, ContactLink } from "./ListingActions";

function Row({ row, copy, interactive }: { row: DetailRow; copy: CopyDictionary; interactive: boolean }) {
  const S = copy.listing.fact_states;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.35fr)] items-baseline gap-x-4 border-t border-line py-3 text-[16px] leading-snug sm:grid-cols-[14rem_minmax(0,1fr)]" data-fact={row.key} data-state={row.state}>
      <dt className="text-ink-2">{row.label}</dt>
      <dd className="min-w-0">
        {row.state === "unknown" ? (
          <span className="flex flex-wrap items-baseline justify-between gap-x-4">
            <span className="text-ink-3">{S.unknown_badge}</span>
            {interactive ? <AskOwnerButton fieldKey={row.key} label={row.label} text={row.question} className="text-link -my-3 text-[15px]">{S.ask_owner_chip}</AskOwnerButton> : null}
          </span>
        ) : row.state === "withheld" ? (
          <span className="flex flex-wrap items-baseline justify-between gap-x-4">
            <span className="text-ink-3">{row.value}</span>
            {interactive ? <ContactLink className="text-link -my-3 text-[15px]">{S.contact_for_detail_chip}</ContactLink> : null}
          </span>
        ) : (
          <>
            <span className={`font-semibold ${row.state === "excluded" ? "text-warn" : ""}`}>{row.value}</span>
            {row.note ? <span className="mt-1 block text-[15px] text-ink-2">{row.note}</span> : null}
            {row.source ? <span className="mt-1 block text-sm text-ink-3">{row.source}</span> : null}
          </>
        )}
      </dd>
    </div>
  );
}

function Section({ id, title, rows, copy, interactive, children }: { id: string; title: string; rows: DetailRow[]; copy: CopyDictionary; interactive: boolean; children?: ReactNode }) {
  if (!rows.length && !children) return null;
  return (
    <section aria-labelledby={`${id}-title`} id={id} className="scroll-mt-24" data-testid={`section-${id}`}>
      <h2 id={`${id}-title`} className="font-display text-[1.75rem] leading-tight font-semibold">{title}</h2>
      {rows.length ? <dl className="mt-3 border-b border-line">{rows.map((r) => <Row key={r.key} row={r} copy={copy} interactive={interactive} />)}</dl> : null}
      {children}
    </section>
  );
}

/** `interactive` is off in the account preview, which has no visitor forms to open. */
export function DetailSections({ page, dimensionCaveat, copy, interactive = true }: { page: PageModel; dimensionCaveat: string; copy: CopyDictionary; interactive?: boolean }) {
  const L = copy.listing;
  return (
    <div className="space-y-12" data-testid="facts-panel">
      <Section id="home" title={L.sections.home_title} rows={page.home} copy={copy} interactive={interactive}>
        <p className="mt-3 text-sm leading-relaxed text-ink-3">{dimensionCaveat}</p>
      </Section>
      <Section id="costs" title={L.sections.costs_terms_title} rows={page.costs} copy={copy} interactive={interactive} />
      <Section id="building" title={L.sections.building_area_title} rows={page.building} copy={copy} interactive={interactive}>
        {page.mapHref ? (
          <div className="mt-1">
            <a href={page.mapHref} target="_blank" rel="noopener noreferrer" className="text-link text-[15px]">{L.media.view_on_map}</a>
            <p className="text-sm text-ink-3">{L.sections.map_location_note}</p>
          </div>
        ) : null}
      </Section>

      <div data-testid="facts-summary">
        {page.moreUnknown.length ? (
          <details className="group border-y border-line" data-testid="more-unknown">
            <summary className="focus-ring flex min-h-14 cursor-pointer list-none items-center justify-between gap-4 rounded-md text-[17px] font-semibold">
              {interpolate(L.missing_facts.remaining_count, { count: page.moreUnknown.length })}
              <svg aria-hidden viewBox="0 0 24 24" className="size-5 shrink-0 text-ink-2 transition-transform group-open:rotate-180" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m6 9 6 6 6-6" /></svg>
            </summary>
            <dl>{page.moreUnknown.map((r) => <Row key={r.key} row={r} copy={copy} interactive={interactive} />)}</dl>
          </details>
        ) : null}
        <p className="mt-5 max-w-[62ch] text-[15px] leading-relaxed text-ink-2">
          {page.summary} {L.sections.provenance_summary}
        </p>
        {interactive && page.missingQuestion ? (
          <AskOwnerButton fieldKey={null} label={null} text={page.missingQuestion} className="btn btn-secondary mt-4">{L.missing_facts.ask_missing_cta}</AskOwnerButton>
        ) : null}
      </div>
    </div>
  );
}
