/**
 * Price, what it leaves out, and what is due at move-in, in that order. Sticky beside the
 * content on desktop; in the flow on phones, where `MobileActionBar` carries the actions.
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import type { PageModel } from "@/lib/listings/page-model";
import { AskOwnerButton, ContactLink, OpenMiraButton } from "./ListingActions";

/** Lead with the owner's own first sentence; use the short badge when there is only one. */
export function splitFeeNote(badge: string, text: string | null): { lead: string; rest: string | null } {
  if (!text) return { lead: badge, rest: null };
  const m = /^(.+?[.!?])\s+(.+)$/s.exec(text.trim());
  return m ? { lead: m[1]!, rest: m[2]! } : { lead: badge, rest: text };
}

/** `interactive` is off in the account preview, which has no visitor forms to open. */
export function PriceRail({ price, copy, interactive = true }: { price: PageModel["price"]; copy: CopyDictionary; interactive?: boolean }) {
  const L = copy.listing;
  const fee = price.fees ? splitFeeNote(price.fees.badge, price.fees.text) : null;
  return (
    <section aria-label={price.label} className="lg:rounded-xl lg:border lg:border-line lg:p-6" data-testid="price-block">
      <p className="text-[15px] text-ink-2">{price.label}</p>
      {price.headline ? (
        <>
          <p className="mt-0.5 flex flex-wrap items-baseline gap-x-1">
            <span className="font-display text-[2.5rem] leading-[1.1] font-semibold" data-testid="price-headline">{price.headline}</span>
            {price.suffix ? <span className="text-lg text-ink-2">{price.suffix}</span> : null}
          </p>
          {price.perSqm ? <p className="mt-1 text-[15px] text-ink-3">{price.perSqm}</p> : null}
        </>
      ) : !interactive ? (
        <p className="mt-0.5 font-display text-2xl font-semibold">{price.askLabel}</p>
      ) : (
        <p className="mt-0.5">
          <AskOwnerButton fieldKey="list_price" label={null} text={price.askQuestion} className="text-link font-display text-2xl">{price.askLabel}</AskOwnerButton>
        </p>
      )}

      {price.fees && fee ? (
        <div className={`mt-3 border-l-[3px] py-0.5 pl-3 text-[15px] leading-snug ${price.fees.state === "confirmed" ? "border-ok" : "border-warn"}`} data-testid="fee-note" data-fact="taxes_and_fees_included">
          <p className={`font-semibold ${price.fees.state === "confirmed" ? "text-ok" : "text-warn"}`}>{fee.lead}</p>
          {fee.rest ? <p className="mt-1 text-ink-2">{fee.rest}</p> : null}
        </div>
      ) : null}

      {price.moveIn ? (
        <div className="mt-6" data-testid="move-in">
          <h2 className="text-[15px] font-semibold">{L.price_panel.move_in_heading}</h2>
          <dl className="mt-1.5 text-[15px]">
            {price.moveIn.rows.map((r) => (
              <div key={r.label} className="flex justify-between gap-4 py-1.5">
                <dt className="text-ink-2">{r.label}</dt>
                <dd className="font-medium tabular-nums">{r.value}</dd>
              </div>
            ))}
            {price.moveIn.total ? (
              <div className="mt-1 flex justify-between gap-4 border-t border-line pt-2.5">
                <dt className="font-semibold">{L.price_panel.move_in_total_row}</dt>
                <dd className="font-semibold tabular-nums">{price.moveIn.total}</dd>
              </div>
            ) : null}
          </dl>
        </div>
      ) : null}

      {interactive ? <div className="mt-6 hidden space-y-2.5 lg:block">
        <ContactLink className="btn btn-primary min-h-12 w-full text-base">{L.lead_form.book_viewing_cta}</ContactLink>
        <OpenMiraButton>{copy.hud.mira_button_label}</OpenMiraButton>
        <p className="pt-1 text-sm leading-relaxed text-ink-3">{L.price_panel.contact_privacy_short}</p>
      </div> : null}
    </section>
  );
}
