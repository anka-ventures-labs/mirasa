/**
 * Landing. The hero is an enfilade: the featured home's own photographs, receding along
 * one floor line, each opening the tour in that room. Then the homes on show, a real photo
 * beside its 3D render, how Mira answers, and the owner's path to a free first tour.
 */
import type { Metadata } from "next";
import { HeroRooms } from "@/components/landing/HeroRooms";
import { MiraProof } from "@/components/landing/MiraProof";
import { normalizeRefCode, resolveSupplyCtaHref } from "@/components/intake/supply-cta";
import { KeyFacts } from "@/components/listing/ListingHeading";
import { PendingBanner } from "@/components/site/PendingBanner";
import { SiteShell } from "@/components/site/SiteShell";
import { getListingPageConfig } from "@/lib/listings/config";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { loadFeaturedListing } from "@/lib/listings/loader";
import { buildPageModel, type PageModel } from "@/lib/listings/page-model";
import { buildQuickChips, type QuickChip } from "@/lib/listings/quick";
import type { ListingV1, Locale } from "@/lib/listings/schema";
import { buildListingView, type ListingView } from "@/lib/listings/view-model";
import { localizedPath } from "@/lib/site/locale";

export const dynamic = "force-dynamic";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };
type Featured = { dossier: ListingV1; view: ListingView; page: PageModel; chips: QuickChip[] };

async function featured(locale: Locale): Promise<Featured | null> {
  try {
    const listing = await loadFeaturedListing();
    if (!listing) return null;
    const view = buildListingView(listing.dossier, locale, getListingPageConfig());
    return { dossier: listing.dossier, view, page: buildPageModel(listing.dossier, view), chips: buildQuickChips(listing.dossier, locale) };
  } catch {
    return null;
  }
}

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const locale = resolveLocale((await searchParams).lang);
  const copy = getCopy(locale);
  return {
    title: `${copy.common.brand} | ${copy.landing.hero.heading}`,
    description: copy.site.footer.tagline,
    alternates: { canonical: localizedPath("/", locale), languages: { vi: "/", en: "/?lang=en" } },
  };
}

export default async function HomePage({ searchParams }: Props) {
  const sp = await searchParams;
  const locale = resolveLocale(sp.lang);
  const copy = getCopy(locale);
  const D = copy.landing;
  const M = copy.listing.media;
  const config = getListingPageConfig();
  const ref = normalizeRefCode(sp.ref);
  const supplyHref = resolveSupplyCtaHref(config.supplyCtaUrl, { ref, locale });
  const external = /^https?:\/\//i.test(supplyHref) ? { target: "_blank", rel: "noopener noreferrer" } : {};
  const home = await featured(locale);
  // Only read inside `home ?` branches.
  const listingPath = `/p/${home?.dossier.slug}`;
  const listingHref = localizedPath(listingPath, locale);
  const verified = home?.view.plan.status === "verified";
  // The render still shows the living room, so it is paired with that room's photograph.
  const living = home?.page.rooms.find((r) => r.id === "living_dining")?.photos[0];
  const poster = home?.view.tour?.poster ?? null;
  const cardPhoto = home?.page.rooms.filter((r) => r.id !== "living_dining" && r.id !== "balcony").flatMap((r) => r.photos).find((p) => p.width >= p.height) ?? home?.view.photos[0];

  return (
    <SiteShell
      locale={locale}
      copy={copy}
      localeHref={(l) => localizedPath(ref ? `/?ref=${encodeURIComponent(ref)}` : "/", l)}
      supplyHref={supplyHref}
      mainClassName="w-full overflow-x-clip"
    >
      <PendingBanner accountHref={localizedPath("/account", locale)} copy={{ body: D.hero.owner_pending_banner, cta: D.hero.owner_pending_cta }} />

      <section aria-labelledby="hero-title" className="mx-auto max-w-6xl px-4 pt-8 sm:px-6 sm:pt-14">
        <div className="grid gap-x-12 gap-y-5 lg:grid-cols-[1.25fr_1fr] lg:items-end">
          <h1 id="hero-title" className="font-display text-[2.375rem] leading-[1.12] font-semibold text-balance sm:text-6xl sm:leading-[1.08]">{D.hero.heading}</h1>
          <div>
            <p className="max-w-[46ch] text-lg leading-relaxed text-ink-2">{verified ? D.hero.support_verified : D.hero.support_estimated}</p>
            <div className="mt-5 flex flex-wrap gap-3">
              {home ? (
                <a href={home.view.tour ? `${listingHref}#tour` : listingHref} className="btn btn-primary min-h-[3.25rem] !px-6 text-[17px]" data-testid="hero-enter">
                  {home.view.tour ? D.hero.enter_3d_cta : D.hero.view_listing_cta}
                </a>
              ) : null}
              <a href={supplyHref} {...external} className={`btn min-h-[3.25rem] !px-5 ${home ? "btn-secondary" : "btn-primary"}`} data-testid="hero-list">{copy.site.header.nav_list_property}</a>
            </div>
          </div>
        </div>
      </section>
      {home ? <HeroRooms rooms={home.page.rooms} listingPath={listingPath} locale={locale} caption={M.real_photo_caption} label={copy.listing.room_browser.section_title} /> : null}

      <div className="mx-auto mt-20 max-w-6xl space-y-24 px-4 pb-24 sm:mt-28 sm:space-y-32 sm:px-6">
        {home ? (
          <section id="homes" aria-labelledby="homes-title" className="scroll-mt-10">
            <h2 id="homes-title" className="font-display text-3xl leading-tight font-semibold sm:text-4xl">{D.homes.section_heading}</h2>
            <article className="relative mt-6 grid gap-x-10 gap-y-5 lg:grid-cols-[1.35fr_1fr] lg:items-center" data-testid="featured-listing">
              {cardPhoto ? (
                // eslint-disable-next-line @next/next/no-img-element
                <img src={cardPhoto.src} alt={cardPhoto.label} width={cardPhoto.width} height={cardPhoto.height} loading="lazy" decoding="async" className="aspect-[4/3] w-full rounded-xl object-cover" />
              ) : null}
              <div>
                <p className="text-[15px] text-ink-2">{home.page.status}</p>
                <h3 className="mt-1 font-display text-[1.75rem] leading-tight font-semibold text-balance">
                  <a href={listingHref} className="focus-ring rounded-sm after:absolute after:inset-0 hover:underline hover:decoration-line-strong hover:underline-offset-4">{home.page.headline}</a>
                </h3>
                {home.page.price.headline ? (
                  <p className="mt-3">
                    <span className="font-display text-2xl font-semibold">{home.page.price.headline}</span>
                    {home.page.price.suffix ? <span className="text-ink-2">{home.page.price.suffix}</span> : null}
                    {home.page.price.fees?.state === "excluded" ? <span className="ml-2 text-[15px] text-warn">({D.homes.fee_excluded_short})</span> : null}
                  </p>
                ) : null}
                <div className="mt-5"><KeyFacts page={home.page} label={copy.listing.sections.facts_title} /></div>
                <span aria-hidden className="btn btn-secondary mt-6">{D.hero.view_listing_cta}</span>
              </div>
            </article>
          </section>
        ) : null}

        {living && poster ? (
          <section aria-labelledby="pair-title" data-testid="photo-pair">
            <div className="max-w-2xl">
              <h2 id="pair-title" className="font-display text-3xl leading-tight font-semibold text-balance sm:text-4xl">{D.photo_pair.heading}</h2>
              <p className="mt-3 text-[17px] leading-relaxed text-ink-2">{D.photo_pair.subtitle}</p>
            </div>
            <div className="mt-7 grid gap-3 sm:grid-cols-2">
              {[
                { src: living.src, alt: living.label, caption: D.photo_pair.real_label, badge: null },
                { src: poster, alt: "", caption: verified ? D.photo_pair.render_verified_label : D.photo_pair.render_estimated_label, badge: M.render_3d_badge },
              ].map((f) => (
                <figure key={f.src}>
                  <div className="relative">
                    {/* eslint-disable-next-line @next/next/no-img-element */}
                    <img src={f.src} alt={f.alt} loading="lazy" decoding="async" className="aspect-[4/3] w-full rounded-xl bg-paper-3 object-cover" />
                    {f.badge ? <span className="absolute top-3 left-3 rounded-md bg-walnut px-2.5 py-1 text-sm font-semibold text-lamp">{f.badge}</span> : null}
                  </div>
                  <figcaption className="mt-2 text-[15px] text-ink-2">{f.caption}</figcaption>
                </figure>
              ))}
            </div>
          </section>
        ) : null}

        <MiraProof copy={copy} chips={home?.chips ?? []} dossier={home?.dossier ?? null} askHref={`${listingHref}#costs`} />
      </div>

      <section id="list-your-property" aria-labelledby="supply-title" className="bg-paper-3" data-testid="supply-section">
        <div className="mx-auto max-w-6xl px-4 py-16 sm:px-6 sm:py-24">
          <h2 id="supply-title" className="max-w-2xl font-display text-3xl leading-tight font-semibold text-balance sm:text-[2.75rem]">{D.owner_section.heading}</h2>
          <ol className="mt-9 grid gap-x-10 gap-y-7 md:grid-cols-3">
            {[
              [D.owner_section.step_1_title, D.owner_section.step_1_body],
              [D.owner_section.step_2_title, D.owner_section.step_2_body],
              [D.owner_section.step_3_title, D.owner_section.step_3_body],
            ].map(([title, body], i) => (
              <li key={title} className="border-t-2 border-walnut pt-4">
                <h3 className="text-lg font-semibold"><span className="tabular-nums">{i + 1}. </span>{title}</h3>
                <p className="mt-2 leading-relaxed text-ink-2">{body}</p>
              </li>
            ))}
          </ol>
          <div className="mt-10 flex flex-wrap items-center gap-x-6 gap-y-3">
            <a href={supplyHref} {...external} className="btn btn-primary min-h-[3.25rem] !px-6 text-[17px]" data-testid="supply-contact">{D.owner_section.cta}</a>
            <p className="text-[15px] text-ink-2">{D.owner_section.footnote}</p>
          </div>
        </div>
      </section>
    </SiteShell>
  );
}
