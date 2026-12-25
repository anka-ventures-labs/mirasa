/**
 * The contact box beside the content on desktop: price, what it leaves out, and how to see
 * the home. On phones `MobileActionBar` carries the actions and the key facts the price.
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import type { PageModel } from "@/lib/listings/page-model";
import { AskOwnerButton, ContactLink } from "./ListingActions";

/** Lead with the owner's own first sentence; use the short badge when there is only one. */
export function splitFeeNote(badge: string, text: string | null): { lead: string; rest: string | null } {
  if (!text) return { lead: badge, rest: null };
  const m = /^(.+?[.!?])\s+(.+)$/s.exec(text.trim());
  return m ? { lead: m[1]!, rest: m[2]! } : { lead: badge, rest: text };
}

/** `interactive` is off in the account preview, which has no visitor forms to open. */
export function PriceRail({ price, copy, interactive = true, className = "" }: { price: PageModel["price"]; copy: CopyDictionary; interactive?: boolean; className?: string }) {
  const P = copy.portal;
  const fee = price.fees ? splitFeeNote(price.fees.badge, price.fees.text) : null;
  return (
    <section aria-label={price.label} className={`rounded-xl border border-line p-5 ${className}`} data-testid="price-block">
      {price.headline ? (
        <>
          <p className="text-2xl leading-tight font-bold text-clay" data-testid="price-headline">{price.headline}{price.suffix}</p>
          {price.perSqm ? <p className="mt-1 text-sm text-ink-3">{price.perSqm}</p> : null}
        </>
      ) : !interactive ? (
        <p className="text-xl font-bold">{price.askLabel}</p>
      ) : (
        <AskOwnerButton fieldKey="list_price" label={null} text={price.askQuestion} className="text-link text-xl">{price.askLabel}</AskOwnerButton>
      )}
      {price.fees && fee ? (
        <p className="mt-1.5 text-sm leading-snug text-ink-2" data-testid="fee-note">
          <span className={`font-semibold ${price.fees.state === "confirmed" ? "text-ok" : "text-warn"}`}>{fee.lead}</span> {fee.rest}
        </p>
      ) : null}
      {interactive ? (
        <>
          <ContactLink className="btn btn-primary mt-4 min-h-12 w-full text-base">{P.contact_button_visit}</ContactLink>
          <p className="mt-2.5 text-sm leading-snug text-ink-3">{P.contact_privacy}</p>
        </>
      ) : null}
    </section>
  );
}

export function MoveInCosts({ moveIn, copy }: { moveIn: PageModel["price"]["moveIn"]; copy: CopyDictionary }) {
  if (!moveIn) return null;
  return (
    <section aria-labelledby="move-in-title" className="rounded-xl bg-paper-2 px-5 py-4" data-testid="move-in">
      <h2 id="move-in-title" className="text-lg font-bold">{copy.portal.detail_movein_title}</h2>
      <dl className="mt-1.5">
        {moveIn.rows.map((r) => (
          <div key={r.label} className="flex justify-between gap-4 py-1.5">
            <dt className="text-ink-2">{r.label}</dt>
            <dd className="font-medium whitespace-nowrap tabular-nums">{r.value}</dd>
          </div>
        ))}
        {moveIn.total ? (
          <div className="mt-1 flex justify-between gap-4 border-t border-line-strong/50 pt-2.5 font-bold">
            <dt>{copy.portal.detail_movein_total}</dt>
            <dd className="whitespace-nowrap tabular-nums">{moveIn.total}</dd>
          </div>
        ) : null}
      </dl>
    </section>
  );
}
