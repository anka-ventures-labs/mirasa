/** One home in the results. The 3D still is the large picture: it is what no other portal has. */
import { CubeIcon } from "@/components/listing/ListingActions";
import { CheckBadge } from "@/components/listing/ListingHeading";
import { confirmedNumber, factDisplay, formatListingDate, placeName } from "@/lib/listings/format";
import { interpolate, type CopyDictionary } from "@/lib/listings/copy";
import type { PageModel } from "@/lib/listings/page-model";
import type { ListingV1, Locale } from "@/lib/listings/schema";
import { factValueText, type ListingView } from "@/lib/listings/view-model";
import { localizedPath } from "@/lib/site/locale";

export type Home = { dossier: ListingV1; view: ListingView; page: PageModel };

export function enterHref(home: Home, locale: Locale, view?: string): string {
  return localizedPath(`/p/${home.dossier.slug}?${view ? `view=${view}&` : ""}enter=1#tour`, locale);
}

export function ListingCard({ home, locale, copy }: { home: Home; locale: Locale; copy: CopyDictionary }) {
  const { dossier, view, page } = home;
  const P = copy.portal;
  const f = dossier.fields;
  const href = localizedPath(`/p/${dossier.slug}`, locale);
  const still = view.tour?.still ?? null;
  // One photograph per room says more than four of the living room.
  const byRoom = page.rooms.map((r) => r.photos[0]!);
  const photos = [...byRoom, ...view.photos.filter((p) => !byRoom.includes(p))];
  const cover = still ?? photos[0]?.src ?? null;
  const thumbs = photos.slice(still ? 0 : 1, still ? 4 : 5);
  const rest = view.photos.length - thumbs.length - (still ? 0 : 1);
  const beds = confirmedNumber(dossier, "bedrooms_total");
  const baths = confirmedNumber(dossier, "bathrooms_total_integer");
  const floor = f.floor_level?.state === "confirmed" ? factValueText("floor_level", f.floor_level, locale) : f.floor_band?.state === "confirmed" ? factValueText("floor_band", f.floor_band, locale) : null;
  const numbers = [factDisplay(f.living_area, locale), beds === null ? null : interpolate(P.beds_short, { n: beds }), baths === null ? null : interpolate(P.baths_short, { n: baths }), floor].filter(Boolean);
  const place = [placeName(f.district, locale), placeName(f.city, locale)].filter(Boolean).join(", ");
  const posted = formatListingDate(dossier.published_at, locale);
  return (
    <article className="overflow-hidden rounded-xl border border-line" data-testid="listing-card">
      <div className={`grid gap-[3px] ${thumbs.length >= 4 ? "sm:grid-cols-[2fr_1fr_1fr]" : thumbs.length ? "sm:grid-cols-[2fr_1fr]" : ""}`}>
        {cover ? (
          <a href={view.tour ? enterHref(home, locale) : href} className={`focus-ring group relative block h-60 overflow-hidden bg-paper-3 -outline-offset-2 sm:h-[20rem] ${thumbs.length > 1 ? "sm:row-span-2" : ""}`} data-testid="card-cover">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={cover} alt={still ? page.renderCaption : (photos[0]?.label ?? "")} loading="lazy" decoding="async" className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.02]" />
            {view.tour ? (
              <>
                <span className="absolute top-3 left-3 inline-flex items-center gap-1.5 rounded-md bg-lamp px-2.5 py-1 text-sm font-bold text-walnut"><CubeIcon className="size-4" />{P.badge_3d}</span>
                <span className="btn btn-primary absolute bottom-3 left-3">{P.card_enter_3d}</span>
              </>
            ) : null}
          </a>
        ) : null}
        {thumbs.map((p, i) => (
          <a key={p.id} href={`${localizedPath(`/p/${dossier.slug}?photo=${p.id}`, locale)}`} aria-label={p.label} className="focus-ring relative hidden min-h-0 overflow-hidden bg-paper-3 -outline-offset-2 sm:block">
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={p.src} alt="" loading="lazy" decoding="async" className="absolute inset-0 h-full w-full object-cover" />
            {i === thumbs.length - 1 && rest > 0 ? <span className="absolute right-2 bottom-2 rounded bg-walnut/85 px-2 py-0.5 text-sm font-semibold text-paper">{interpolate(P.photos_more, { n: rest })}</span> : null}
          </a>
        ))}
      </div>
      <div className="px-4 py-4 sm:px-5">
        <h3 className="text-lg leading-snug font-bold text-balance"><a href={href} className="focus-ring rounded-sm hover:text-clay">{page.headline}</a></h3>
        <p className="mt-1.5 flex flex-wrap items-baseline gap-x-5 gap-y-0.5 font-semibold">
          <span className="text-xl font-bold text-clay">{page.price.headline ?? page.price.askLabel}{page.price.suffix}</span>
          {numbers.map((n) => <span key={n}>{n}</span>)}
          {place ? <span className="font-normal text-ink-3">{place}</span> : null}
        </p>
        {page.price.fees?.state === "excluded" ? <p className="mt-0.5 text-sm text-warn">{page.price.fees.badge}</p> : null}
        <p className="mt-2 line-clamp-2 max-w-[90ch] text-[15px] leading-relaxed text-ink-2">{page.description.join(" ")}</p>
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 border-t border-line px-4 py-3 text-sm text-ink-3 sm:px-5">
        {page.planStamp.status === "verified" ? <CheckBadge title={page.planStamp.tooltip}>{P.badge_plan_checked}</CheckBadge> : null}
        {view.photos.length ? <CheckBadge>{P.badge_photos_real}</CheckBadge> : null}
        {posted ? <span>{interpolate(P.card_posted, { date: posted })}</span> : null}
        <span className="flex flex-wrap gap-2 sm:ml-auto">
          <a href={href} className="btn btn-secondary">{P.card_view}</a>
          <a href={`${href}#contact`} className="btn btn-secondary">{P.card_contact}</a>
        </span>
      </div>
    </article>
  );
}
