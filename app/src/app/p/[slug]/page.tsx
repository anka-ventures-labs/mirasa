/**
 * Public property page `/p/[slug]` (§4.2, §4.9). Server-rendered and complete without
 * JavaScript; client islands add the tour, lightbox, Mira drawer and forms.
 * Everything rendered comes from the privacy-filtered public dossier + locked copy.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AskOwnerDialog } from "@/components/listing/AskOwnerDialog";
import { Description, DetailSections, H2 } from "@/components/listing/DetailSections";
import { HeroMedia } from "@/components/listing/HeroMedia";
import { LeadForm } from "@/components/listing/LeadForm";
import { Breadcrumb, KeyFacts, ListingHeading } from "@/components/listing/ListingHeading";
import { MobileActionBar } from "@/components/listing/MobileActionBar";
import { OwnerBar } from "@/components/listing/OwnerBar";
import { PhotoLightbox } from "@/components/listing/PhotoLightbox";
import { MoveInCosts, PriceRail } from "@/components/listing/PriceRail";
import { RoomBrowser } from "@/components/listing/RoomBrowser";
import { RoomStrip } from "@/components/listing/RoomStrip";
import { ShareButton } from "@/components/listing/ShareButton";
import { SupplyCtaBanner } from "@/components/listing/SupplyCtaBanner";
import { VideoSection } from "@/components/listing/VideoSection";
import { normalizeRefCode, resolveSupplyCtaHref } from "@/components/intake/supply-cta";
import { SiteFooter } from "@/components/site/SiteFooter";
import { SiteHeader } from "@/components/site/SiteHeader";
import { MiraChatBox } from "@/components/tour/MiraChatBox";
import { MiraRoot } from "@/components/tour/MiraContext";
import { TourStage } from "@/components/tour/TourStage";
import { getListingPageConfig } from "@/lib/listings/config";
import { COPY_VERSION, getCopy, resolveLocale } from "@/lib/listings/copy";
import { formatListingDate } from "@/lib/listings/format";
import { interpolate } from "@/lib/listings/interpolate";
import { getPublishedListing } from "@/lib/listings/loader";
import { buildPageModel } from "@/lib/listings/page-model";
import { buildJsonLd, buildShareMetadata, canonicalUrl, serializeJsonLd, toNextMetadata } from "@/lib/listings/projection";
import { buildQuickChips, prioritizeChips } from "@/lib/listings/quick";
import { listingCode } from "@/lib/listings/slug";
import { buildListingView } from "@/lib/listings/view-model";
import { localizedPath } from "@/lib/site/locale";

type PageProps = {
  params: Promise<{ slug: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

function first(value: string | string[] | undefined): string | null {
  const v = Array.isArray(value) ? value[0] : value;
  return typeof v === "string" && v.length <= 128 ? v : null;
}

export async function generateMetadata({ params, searchParams }: PageProps): Promise<Metadata> {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const listing = await getPublishedListing(slug);
  if (!listing) return { title: getCopy("vi").common.brand, robots: { index: false, follow: false } };
  const locale = resolveLocale(sp.lang);
  const config = getListingPageConfig();
  return toNextMetadata(buildShareMetadata(listing.dossier, locale, config), config.appOrigin);
}

export default async function ListingPage({ params, searchParams }: PageProps) {
  const [{ slug }, sp] = await Promise.all([params, searchParams]);
  const listing = await getPublishedListing(slug);
  if (!listing) notFound();

  const { dossier } = listing;
  const locale = resolveLocale(sp.lang);
  const copy = getCopy(locale);
  const L = copy.listing;
  const config = getListingPageConfig();
  const view = buildListingView(dossier, locale, config);
  const page = buildPageModel(dossier, view);
  const jsonLd = buildJsonLd(dossier, config);
  const chips = prioritizeChips(buildQuickChips(dossier, locale));
  const shareUrl = canonicalUrl(dossier, config, locale);
  // C5: the supply CTA opens self-service `/create`, carrying any `?ref=` code so it
  // survives CTA → `/create` → `/r/<code>` → signup (docs/INTAKE_UI.md).
  const supplyHref = resolveSupplyCtaHref(config.supplyCtaUrl, { ref: normalizeRefCode(sp.ref), locale });

  const viewParam = first(sp.view);
  const initialView = viewParam && view.tour?.views.some((v) => v.id === viewParam) ? viewParam : null;
  const photoParam = first(sp.photo);
  const initialPhoto = photoParam && view.photos.some((p) => p.id === photoParam) ? photoParam : null;

  // Wide photographs lead: a portrait crop loses most of a landscape hero.
  const landscape = view.photos.filter((p) => p.width >= p.height);
  const heroPhotos = [...landscape, ...view.photos.filter((p) => !landscape.includes(p))]
    .slice(0, 2)
    .map((p) => ({ id: p.id, src: p.src, label: p.label, width: p.width, height: p.height }));
  // Referral codes survive a language switch, like every other hop to `/create`.
  const ref = normalizeRefCode(sp.ref);
  const localeHref = (target: "vi" | "en") => localizedPath(`/p/${dossier.slug}${ref ? `?ref=${encodeURIComponent(ref)}` : ""}`, target);
  const support = copy.site.footer.support_email;
  const reportHref = `mailto:${support}?subject=${encodeURIComponent(`${L.report.link_label}: ${dossier.slug}`)}`;
  const P = copy.portal;
  const deal = dossier.property_type === "ResidentialLease" ? "rent" : "sale";
  const listHref = localizedPath(deal === "rent" ? "/#homes" : "/?deal=sale#homes", locale);
  const postedAt = formatListingDate(dossier.published_at, locale);
  const tabs = [
    view.tour ? { href: "#tour", label: P.detail_tab_3d } : null,
    view.photos.length ? { href: "#photos", label: interpolate(P.detail_tab_photos, { n: view.photos.length }) } : null,
    view.video ? { href: "#video", label: P.detail_tab_video } : null,
  ].filter((t): t is { href: string; label: string } => t !== null);
  const strip = page.rooms
    .slice(0, 7)
    .map((r) => ({ id: r.id, label: r.label, viewId: view.tour ? r.viewId : null, photo: { id: r.photos[0]!.id, src: r.photos[0]!.src } }));

  return (
    <MiraRoot
      slug={dossier.slug}
      locale={locale}
      copy={{
        mira: copy.mira,
        hud: copy.hud,
        common: {
          close: copy.common.close,
          unknown_error: copy.common.unknown_error,
          rate_limited: copy.common.rate_limited,
          network_error: copy.common.network_error,
          retry: copy.common.retry,
        },
        chat: {
          mira_name: P.mira_name,
          mira_role: P.mira_role,
          mira_greeting: P.mira_greeting,
          mira_suggest_label: P.mira_suggest_label,
          mira_placeholder: P.mira_placeholder,
          mira_send: P.mira_send,
          mira_expand: P.mira_expand,
        },
        askOwnerChip: L.fact_states.ask_owner_chip,
        contactChip: L.fact_states.contact_for_detail_chip,
      }}
      chips={chips}
      views={view.tour?.views ?? []}
      photos={view.photos.map((p) => ({ id: p.id, label: p.label }))}
      signInUrl={config.signInUrl}
    >
      {jsonLd ? (
        <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: serializeJsonLd(jsonLd) }} />
      ) : null}
      <div lang={locale} className="flex min-h-dvh flex-col bg-paper text-ink">
        <SiteHeader locale={locale} copy={copy} localeHref={localeHref} supplyHref={supplyHref} sticky />
        <OwnerBar slug={dossier.slug} locale={locale} shareUrl={shareUrl} copied={copy.common.copied} copy={L.price_panel} />

        <main className="mx-auto w-full max-w-[75rem] flex-1 px-4 pb-20 sm:px-6">
          <nav aria-label={copy.site.header.nav_explore}>
            <Breadcrumb items={[{ label: deal === "rent" ? P.nav_rent : P.nav_buy, href: listHref }, ...page.breadcrumb.map((label) => ({ label }))]} />
          </nav>
          {/* Phones read: 3D, title, price, description, Mira, details. Desktop keeps contact and Mira beside it all. */}
          <div className="grid gap-x-8 lg:grid-cols-[minmax(0,1fr)_21.5rem]">
            <div className="min-w-0 lg:col-start-1">
              <section aria-label={view.tour ? L.hero.tour_ready_badge : L.sections.gallery_title} className="max-sm:-mx-4" data-testid="tour-section">
                {view.tour ? (
                  <TourStage
                    locale={locale}
                    tour={{
                      src: view.tour.src,
                      sizeMb: view.tour.sizeMb,
                      views: view.tour.views,
                      poster: view.tour.poster,
                      still: view.tour.still,
                    }}
                    photos={view.photos.map((p) => ({ id: p.id, label: p.label, view: p.viewId }))}
                    toursOrigin={config.toursOrigin}
                    tourMode={config.tourMode}
                    initialView={initialView}
                    autoEnter={first(sp.enter) === "1"}
                    title={page.headline}
                    supplyCtaHref={supplyHref}
                    copy={{
                      stage: { title: P.detail_stage_title, note: P.detail_stage_note, enter: P.detail_enter },
                      media: { render_3d_badge: L.media.render_3d_badge, real_photo_caption: L.media.real_photo_caption },
                      renderCaption: page.renderCaption,
                      tourCard: L.tour_card,
                      hud: { eyebrow: copy.hud.eyebrow, jump_to_room_chip: copy.hud.jump_to_room_chip, mira_button_label: copy.hud.mira_button_label },
                      common: { close: copy.common.close, copied: copy.common.copied, cancel: copy.common.cancel },
                      tourReady: L.hero.tour_ready_badge,
                      supplyCta: { label: L.supply_cta.page_banner_cta, shortLabel: P.nav_post },
                    }}
                  />
                ) : (
                  <>
                    <HeroMedia photos={heroPhotos} photoCount={view.photos.length} copy={{ openPhoto: copy.hud.open_photo_chip, realCaption: L.media.real_photo_caption, viewAll: L.media.view_all_photos }} />
                    <p className="px-4 py-2.5 text-[15px] text-ink-2 sm:px-0">{P.detail_3d_none}</p>
                  </>
                )}
                {tabs.length > 1 ? (
                  <nav aria-label={L.sections.gallery_title} className="flex border-y border-line sm:rounded-b-lg sm:border-x" data-testid="media-tabs">
                    {tabs.map((t, i) => (
                      <a key={t.href} href={t.href} className={`focus-ring flex min-h-12 flex-auto items-center justify-center px-2 text-center text-sm whitespace-nowrap sm:flex-1 sm:text-[15px] font-semibold -outline-offset-2 ${i ? "border-l border-line text-ink-2 hover:bg-paper-2 hover:text-ink" : "bg-walnut text-paper sm:rounded-bl-lg"}`}>{t.label}</a>
                    ))}
                  </nav>
                ) : null}
                <RoomStrip rooms={strip} label={P.detail_rooms_title} hint={P.detail_rooms_link} />
              </section>

              <div className="mt-5 space-y-5 sm:mt-6">
                <ListingHeading page={page} planSourceLabel={L.plan_badge.source_label} />
                <KeyFacts page={page} copy={copy}>
                  <ShareButton url={shareUrl} title={view.shareTitle} label={P.detail_share} copiedLabel={copy.common.copied} className="text-link gap-1.5 !text-ink-2 !no-underline hover:!underline" />
                  <a href={reportHref} className="text-link !text-ink-2 !no-underline hover:!underline" data-testid="report-listing">{P.detail_report}</a>
                </KeyFacts>
                <Description page={page} copy={copy} />
              </div>
            </div>

            <aside aria-label={P.contact_title} className="mt-8 min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0">
              <div className="flex flex-col gap-4 lg:sticky lg:top-20 lg:max-h-[calc(100dvh-6rem)]">
                <PriceRail price={page.price} copy={copy} className="shrink-0 max-lg:hidden" />
                <MiraChatBox className="h-[29rem] lg:h-[27rem] lg:min-h-[19rem] lg:shrink" />
              </div>
            </aside>

            <div className="mt-10 min-w-0 space-y-10 lg:col-start-1">
              <MoveInCosts moveIn={page.price.moveIn} copy={copy} />
              <RoomBrowser rooms={page.rooms} roomsWithoutPhotos={page.roomsWithoutPhotos} tourAvailable={Boolean(view.tour)} copy={copy} />

              {view.video ? (
                <VideoSection
                  video={view.video}
                  copy={{ title: L.sections.video_title, subtitle: L.sections.video_subtitle, noAudio: L.sections.video_no_audio_note, play: L.media.watch_video_cta }}
                />
              ) : null}

              <DetailSections page={page} dimensionCaveat={view.dimensionCaveat} copy={copy} />

              {view.faq.length ? (
                <section aria-labelledby="faq-title">
                  <h2 id="faq-title" className={H2}>{L.sections.faq_title}</h2>
                  <dl className="mt-3 border-b border-line">
                    {view.faq.map((q) => (
                      <div key={q.id} className="border-t border-line py-4">
                        <dt className="font-semibold">{q.question}</dt>
                        <dd className="mt-1 text-ink-2">
                          {q.answer}
                          <span className="mt-1 block text-sm text-ok">{L.sections.owner_answered_tag}</span>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ) : null}

              <LeadForm
                slug={dossier.slug}
                locale={locale}
                copyVersion={COPY_VERSION}
                turnstileSiteKey={config.turnstileSiteKey}
                legal={{
                  privacyHref: localizedPath("/privacy", locale),
                  privacyLabel: copy.auth_account.signin.privacy_link_label,
                  termsHref: localizedPath("/terms", locale),
                  termsLabel: copy.auth_account.signin.terms_link_label,
                }}
                copy={{
                  form: L.lead_form,
                  common: {
                    unknown_error: copy.common.unknown_error,
                    network_error: copy.common.network_error,
                    rate_limited: copy.common.rate_limited,
                  },
                }}
              />

              <dl className="grid grid-cols-2 gap-x-6 gap-y-3 border-y border-line py-4 sm:grid-cols-4" data-testid="listing-meta">
                {[
                  [P.detail_meta_posted, postedAt],
                  [P.detail_meta_updated, formatListingDate(dossier.modification_timestamp, locale)],
                  [P.detail_meta_type, deal === "rent" ? P.nav_rent : P.nav_buy],
                  [P.detail_meta_id, listingCode(dossier.slug)],
                ].map(([label, value]) => value ? (
                  <div key={label}>
                    <dt className="text-sm text-ink-3">{label}</dt>
                    <dd className="font-semibold">{value}</dd>
                  </div>
                ) : null)}
              </dl>
            </div>
          </div>

          <div className="mt-16">
            <SupplyCtaBanner
              href={supplyHref}
              copy={{ title: L.supply_cta.page_banner_title, body: L.supply_cta.page_banner_body, cta: L.supply_cta.page_banner_cta }}
            />
          </div>
        </main>

        <SiteFooter locale={locale} copy={copy} supplyHref={supplyHref} actionBarSpace />
      </div>

      <MobileActionBar
        price={{ headline: page.price.headline ?? page.price.askLabel, suffix: page.price.suffix }}
        note={page.price.fees?.state === "excluded" ? copy.landing.homes.fee_excluded_short : null}
        copy={{ mira: L.mobile_bar.ask_mira, miraAria: copy.hud.mira_button_label, book: L.mobile_bar.book_viewing }}
      />
      <PhotoLightbox
        photos={view.photos.map((p) => ({
          id: p.id,
          src: p.src,
          label: p.label,
          viewId: p.viewId,
          viewLabel: p.viewLabel,
        }))}
        initialPhotoId={initialPhoto}
        tourAvailable={Boolean(view.tour)}
        copy={{ title: L.sections.gallery_title, close: copy.common.close, openPhoto: copy.hud.open_photo_chip, jumpToRoom: copy.hud.jump_to_room_chip }}
      />
      <AskOwnerDialog
        slug={dossier.slug}
        locale={locale}
        turnstileSiteKey={config.turnstileSiteKey}
        copy={{
          ask: L.ask_owner,
          turnstileLoading: L.lead_form.turnstile_loading,
          common: {
            close: copy.common.close,
            network_error: copy.common.network_error,
            rate_limited: copy.common.rate_limited,
            unknown_error: copy.common.unknown_error,
          },
        }}
      />
    </MiraRoot>
  );
}
