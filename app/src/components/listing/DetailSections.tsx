/**
 * Description, the fact table, what nobody has stated yet, and the building on a map. Each
 * fact has one row; a gap is a question for the owner, never a blank. Server component,
 * readable without JavaScript.
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import type { DetailRow, PageModel } from "@/lib/listings/page-model";
import { AskOwnerButton, ContactLink } from "./ListingActions";

export const H2 = "text-xl leading-tight font-bold sm:text-[1.375rem]";

export function Description({ page, copy }: { page: PageModel; copy: CopyDictionary }) {
  if (!page.description.length) return null;
  return (
    <section aria-labelledby="description-title" data-testid="description">
      <h2 id="description-title" className={H2}>{copy.portal.detail_desc_title}</h2>
      <p className="mt-2.5 max-w-[70ch] leading-relaxed text-ink-2">{page.description.join(" ")}</p>
    </section>
  );
}

function Fact({ row, copy, interactive }: { row: DetailRow; copy: CopyDictionary; interactive: boolean }) {
  return (
    <div className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-x-3 border-b border-line py-2.5 leading-snug" data-fact={row.key} data-state={row.state}>
      <dt className="text-ink-3">{row.label}</dt>
      <dd className="min-w-0">
        {row.state === "withheld" ? (
          <>
            <span className="text-ink-3">{row.value}</span>
            {interactive ? <ContactLink className="text-link -my-2 ml-3 text-[15px]">{copy.listing.fact_states.contact_for_detail_chip}</ContactLink> : null}
          </>
        ) : (
          <>
            <span className={`font-semibold ${row.state === "excluded" ? "text-warn" : ""}`}>{row.value}</span>
            {row.note ? <span className="mt-0.5 block text-sm text-ink-2">{row.note}</span> : null}
            {row.source ? <span className="mt-0.5 block text-sm text-ink-3">{row.source}</span> : null}
          </>
        )}
      </dd>
    </div>
  );
}

/** `interactive` is off in the account preview, which has no visitor forms to open. */
export function DetailSections({ page, dimensionCaveat, copy, interactive = true }: { page: PageModel; dimensionCaveat: string; copy: CopyDictionary; interactive?: boolean }) {
  const L = copy.listing;
  const P = copy.portal;
  return (
    <div className="space-y-10" data-testid="facts-panel">
      <section id="facts" aria-labelledby="facts-title" className="scroll-mt-24">
        <h2 id="facts-title" className={H2}>{P.detail_facts_title}</h2>
        <dl className="mt-2.5 border-t border-line md:grid md:grid-cols-2 md:gap-x-9">
          {page.facts.map((r) => <Fact key={r.key} row={r} copy={copy} interactive={interactive} />)}
        </dl>
        <p className="mt-3 text-sm leading-relaxed text-ink-3" data-testid="facts-summary">{L.sections.provenance_summary} {dimensionCaveat}</p>
      </section>

      {page.missing.length ? (
        <section aria-labelledby="missing-title" className="rounded-xl border border-line p-5" data-testid="missing-facts">
          <h2 id="missing-title" className="text-lg font-bold">{P.detail_missing_title}</h2>
          <p className="mt-1 max-w-[65ch] text-[15px] leading-relaxed text-ink-2">{P.detail_missing_body}</p>
          <ul className="mt-3 flex flex-wrap gap-2">
            {page.missing.map((r) => (
              <li key={r.key} data-fact={r.key} data-state="unknown">
                {interactive ? (
                  <AskOwnerButton fieldKey={r.key} label={null} text={r.question} className="btn btn-secondary !px-3.5 !font-medium">
                    {r.label}
                    <span className="text-clay">?</span>
                    <span className="sr-only">{L.fact_states.unknown_badge}. {L.fact_states.ask_owner_chip}</span>
                  </AskOwnerButton>
                ) : (
                  <span className="inline-flex min-h-11 items-center rounded-lg bg-paper-2 px-3.5 text-[15px]">{r.label}</span>
                )}
              </li>
            ))}
          </ul>
          {interactive && page.missingQuestion ? (
            <AskOwnerButton fieldKey={null} label={null} text={page.missingQuestion} className="text-link mt-2 text-[15px]">{L.missing_facts.ask_missing_cta}</AskOwnerButton>
          ) : null}
        </section>
      ) : null}

      {page.mapHref ? (
        <section id="map" aria-labelledby="map-title" className="scroll-mt-24">
          <h2 id="map-title" className={H2}>{P.detail_map_title}</h2>
          <div className="mt-2.5 flex flex-wrap items-center gap-x-6 gap-y-3 rounded-xl bg-paper-2 px-5 py-4">
            <div className="min-w-0 flex-1 basis-64">
              <p className="font-semibold">{page.address}</p>
              <p className="mt-0.5 text-sm text-ink-3">{P.detail_map_note}</p>
            </div>
            <a href={page.mapHref} target="_blank" rel="noopener noreferrer" className="btn btn-secondary">{P.detail_open_map}</a>
          </div>
        </section>
      ) : null}
    </div>
  );
}
