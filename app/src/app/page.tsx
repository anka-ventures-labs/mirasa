/**
 * Home page: a listings portal whose first picture is a home you can walk into. Hero with the
 * featured tour, the search box, the results, what 3D settles before a visit, how Mira
 * answers, and the owner's way in. Every search is a plain link; nothing here needs scripts.
 */
import type { Metadata } from "next";
import { FilterLinks } from "@/components/home/FilterLinks";
import { enterHref, ListingCard, type Home } from "@/components/home/ListingCard";
import { homeHref, SearchBox } from "@/components/home/SearchBox";
import { SortSelect } from "@/components/home/SortSelect";
import { MiraProof } from "@/components/landing/MiraProof";
import { normalizeRefCode, resolveSupplyCtaHref } from "@/components/intake/supply-cta";
import { CubeIcon } from "@/components/listing/ListingActions";
import { PendingBanner } from "@/components/site/PendingBanner";
import { SiteShell } from "@/components/site/SiteShell";
import { getListingPageConfig } from "@/lib/listings/config";
import { getCopy, interpolate, resolveLocale } from "@/lib/listings/copy";
import { loadCatalog, loadFeaturedListing } from "@/lib/listings/loader";
import { buildPageModel } from "@/lib/listings/page-model";
import { buildQuickChips } from "@/lib/listings/quick";
import type { ListingV1, Locale } from "@/lib/listings/schema";
import { dealOf, isFiltered, parseSearch, searchListings, searchParams } from "@/lib/listings/search";
import { buildListingView } from "@/lib/listings/view-model";
import { localizedPath } from "@/lib/site/locale";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

/** Rooms offered under the hero picture, best first; only those the tour can stand in. */
const HERO_ROOMS = ["living_dining", "kitchen", "master_bedroom", "balcony"];
/** With fewer homes than this, quick filters would mostly lead to an empty page. */
const FILTERS_FROM = 4;

function toHome(dossier: ListingV1, locale: Locale): Home {
  const view = buildListingView(dossier, locale, getListingPageConfig());
  return { dossier, view, page: buildPageModel(dossier, view) };
}

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const sp = await searchParams;
  const locale = resolveLocale(sp.lang);
  const P = getCopy(locale).portal;
  return {
    title: P.home_meta_title,
    description: P.home_meta_description,
    alternates: { canonical: localizedPath("/", locale), languages: { vi: "/", en: "/?lang=en" } },
    // Filter combinations are for people; search engines get the page itself.
    ...(isFiltered(parseSearch(sp)) ? { robots: { index: false, follow: true } } : {}),
  };
}

export default async function HomePage({ searchParams: params }: Props) {
  const sp = await params;
  const locale = resolveLocale(sp.lang);
  const copy = getCopy(locale);
  const P = copy.portal;
  const ref = normalizeRefCode(sp.ref);
  const supplyHref = resolveSupplyCtaHref(getListingPageConfig().supplyCtaUrl, { ref, locale });
  const external = /^https?:\/\//i.test(supplyHref) ? { target: "_blank", rel: "noopener noreferrer" } : {};

  const search = parseSearch(sp);
  const filtered = isFiltered(search);
  const [catalog, featuredListing] = await Promise.all([loadCatalog(), loadFeaturedListing()]);
  const all = (catalog ?? []).map((l) => l.dossier);
  const results = searchListings(all, search).map((d) => toHome(d, locale));
  const sameDeal = all.filter((d) => dealOf(d) === search.deal).length;
  const showFilters = sameDeal >= FILTERS_FROM;
  const hero = featuredListing ? toHome(featuredListing.dossier, locale) : null;
  const heroTour = hero?.view.tour ?? null;
  const heroPicture = heroTour?.still ?? heroTour?.poster ?? null;
  const heroRooms = heroTour ? HERO_ROOMS.flatMap((id) => hero!.page.rooms.find((r) => r.id === id && r.viewId) ?? hero!.page.roomsWithoutPhotos.find((r) => r.id === id && r.viewId) ?? []) : [];

  return (
    <SiteShell
      locale={locale}
      copy={copy}
      localeHref={(l) => {
        const q = new URLSearchParams(searchParams(search));
        if (ref) q.set("ref", ref);
        return localizedPath(q.size ? `/?${q}` : "/", l);
      }}
      supplyHref={supplyHref}
      mainClassName="w-full overflow-x-clip"
    >
      <PendingBanner accountHref={localizedPath("/account", locale)} copy={{ body: copy.landing.hero.owner_pending_banner, cta: copy.landing.hero.owner_pending_cta }} />

      <section aria-labelledby="hero-title" className="bg-walnut text-paper" data-testid="hero">
        <div className={heroTour ? "flex flex-col lg:grid lg:grid-cols-[minmax(25rem,calc((100vw-75rem)/2+27rem))_minmax(0,1fr)]" : "mx-auto max-w-[75rem]"}>
          <div className={`flex flex-col justify-center px-4 pt-5 pb-8 max-lg:order-2 sm:px-6 lg:pt-10 lg:pr-9 lg:pb-24 ${heroTour ? "lg:pl-[max(1.5rem,calc((100vw-75rem)/2+1.5rem))]" : ""}`}>
            <h1 id="hero-title" className="text-[1.75rem] leading-[1.18] font-bold text-balance lg:text-[2.5rem]">{P.hero_title}</h1>
            <p className="mt-3 max-w-[46ch] text-base leading-relaxed text-paper/85 lg:text-[17px]">{P.hero_sub}</p>
            {heroTour ? <EnterButton href={enterHref(hero!, locale)} label={P.hero_enter_3d} className="mt-6 self-start max-lg:hidden" testId="hero-enter" /> : null}
          </div>
          {heroTour ? (
            <div className="relative h-[19rem] overflow-hidden sm:h-[24rem] lg:h-[31rem]">
              {heroPicture ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={heroPicture} alt={heroTour.still ? hero!.page.renderCaption : copy.listing.media.real_photo_caption} decoding="async" fetchPriority="high" className="absolute inset-0 h-full w-full object-cover" />
              ) : null}
              <div className="absolute inset-0 grid place-items-center pb-10 lg:hidden"><EnterButton href={enterHref(hero!, locale)} label={P.hero_enter_3d} /></div>
              {heroRooms.length ? (
                <nav aria-label={P.hero_room_hint} className="no-scrollbar absolute inset-x-0 bottom-0 flex gap-2 overflow-x-auto p-3 lg:bottom-14 lg:p-5" data-testid="hero-rooms">
                  {heroRooms.map((r) => (
                    <a key={r.id} href={enterHref(hero!, locale, r.viewId!)} className="focus-ring inline-flex min-h-11 shrink-0 items-center rounded-md bg-walnut/88 px-3.5 text-[15px] font-semibold hover:bg-walnut focus-visible:!outline-paper">{r.label}</a>
                  ))}
                </nav>
              ) : null}
            </div>
          ) : null}
        </div>
      </section>

      <div className="mx-auto max-w-[75rem] px-4 sm:px-6">
        <div className="relative z-10 -mt-3 lg:-mt-14"><SearchBox search={search} locale={locale} copy={copy} referral={ref} /></div>

        <section id="homes" aria-labelledby="homes-title" className="mt-9 scroll-mt-6 sm:mt-11">
          <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
            <h2 id="homes-title" className="text-[1.375rem] leading-tight font-bold sm:text-2xl">
              {filtered ? P.results_filtered_title : P.list_title}
              {results.length ? <span className="ml-3 text-[15px] font-normal text-ink-3">{interpolate(P.results_count, { count: results.length })}</span> : null}
            </h2>
            {results.length > 1 ? (
              <form action="/#homes" method="get" className="flex items-center gap-2">
                {[...new URLSearchParams(searchParams(search, { sort: "newest" }))].map(([k, v]) => <input key={k} type="hidden" name={k} value={v} />)}
                {locale === "en" ? <input type="hidden" name="lang" value="en" /> : null}
                {ref ? <input type="hidden" name="ref" value={ref} /> : null}
                <SortSelect value={search.sort} label={P.list_sort_label} apply={P.sort_apply} options={[{ value: "newest", label: P.list_sort_newest }, { value: "price_low", label: P.list_sort_price_low }, { value: "price_high", label: P.list_sort_price_high }]} />
              </form>
            ) : null}
          </div>
          <div className={`mt-4 ${showFilters ? "lg:grid lg:grid-cols-[minmax(0,1fr)_17.5rem] lg:gap-8" : ""}`}>
            <div className="space-y-5">
              {results.map((h) => <ListingCard key={h.dossier.slug} home={h} locale={locale} copy={copy} />)}
              {results.length ? null : (
                <div className="rounded-xl border border-line px-5 py-8 text-center" data-testid="no-results">
                  <p className="text-lg font-bold">{catalog === null ? copy.common.unknown_error : sameDeal ? P.empty_title : search.deal === "sale" ? P.empty_buy_title : P.empty_title}</p>
                  {catalog === null ? null : <p className="mx-auto mt-1.5 max-w-[60ch] text-ink-2">{!sameDeal && search.deal === "sale" ? P.empty_buy_body : P.empty_body}</p>}
                  {filtered || search.deal === "sale" ? (
                    <a href={homeHref(sameDeal ? searchParams(search, { q: "", type: "", price: "", area: "", beds: "", tour: false }) : "", locale)} className="btn btn-secondary mt-4">
                      {sameDeal || search.deal === "rent" ? P.clear_filters : P.search_tab_rent}
                    </a>
                  ) : null}
                </div>
              )}
              {all.length < FILTERS_FROM ? (
                <div className="flex flex-col gap-x-8 gap-y-3 rounded-xl bg-paper-2 px-5 py-4 sm:flex-row sm:items-center sm:justify-between">
                  <p className="max-w-[70ch] text-ink-2">{P.few_homes_note}</p>
                  <a href={supplyHref} {...external} className="btn btn-secondary shrink-0" data-testid="hero-list">{P.nav_post}</a>
                </div>
              ) : null}
            </div>
            {showFilters ? <FilterLinks search={search} locale={locale} copy={copy} /> : null}
          </div>
        </section>

        <section id="why" aria-labelledby="why-title" className="mt-14 scroll-mt-10">
          <h2 id="why-title" className="text-[1.375rem] leading-tight font-bold sm:text-2xl">{P.why_title}</h2>
          <ul className="mt-5 grid gap-x-6 gap-y-8 md:grid-cols-3">
            {([
              ["furniture", P.why_1_title, P.why_1_body],
              ["rooms", P.why_2_title, P.why_2_body],
              ["light", P.why_3_title, P.why_3_body],
            ] as const).map(([image, title, body]) => (
              <li key={image}>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={`/home/${image}.jpg`} alt="" width={800} height={450} loading="lazy" decoding="async" className="aspect-video w-full rounded-xl bg-paper-3 object-cover" />
                <h3 className="mt-3 text-[17px] font-bold">{title}</h3>
                <p className="mt-1 leading-relaxed text-ink-2">{body}</p>
              </li>
            ))}
          </ul>
        </section>

        <div className="mt-14 mb-16">
          <MiraProof copy={copy} chips={hero ? buildQuickChips(hero.dossier, locale) : []} dossier={hero?.dossier ?? null} askHref={hero ? localizedPath(`/p/${hero.dossier.slug}#mira`, locale) : ""} />
        </div>
      </div>

      <section id="list-your-property" aria-labelledby="supply-title" className="bg-paper-3" data-testid="supply-section">
        <div className="mx-auto flex max-w-[75rem] flex-col gap-x-12 gap-y-5 px-4 py-10 sm:px-6 md:flex-row md:items-center md:justify-between">
          <div>
            <h2 id="supply-title" className="text-[1.375rem] leading-tight font-bold sm:text-2xl">{P.post_title}</h2>
            <p className="mt-2 max-w-[62ch] leading-relaxed text-ink-2">{P.post_body}</p>
          </div>
          <div className="shrink-0 md:text-center">
            <a href={supplyHref} {...external} className="btn btn-primary min-h-[3.25rem] !px-7 text-[17px]" data-testid="supply-contact">{P.post_button}</a>
            <p className="mt-2 text-sm text-ink-3">{P.post_note}</p>
          </div>
        </div>
      </section>
    </SiteShell>
  );
}

function EnterButton({ href, label, className = "", testId }: { href: string; label: string; className?: string; testId?: string }) {
  return (
    <a href={href} className={`btn btn-primary min-h-[3.25rem] !px-6 text-[17px] focus-visible:!outline-paper ${className}`} data-testid={testId}>
      <CubeIcon />
      {label}
    </a>
  );
}
