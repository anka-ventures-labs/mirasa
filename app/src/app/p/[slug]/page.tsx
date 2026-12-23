/**
 * Public property page `/p/[slug]` (§4.2, §4.9). Server-rendered and complete without
 * JavaScript; client islands add the tour, lightbox, Mira drawer and forms.
 * Everything rendered comes from the privacy-filtered public dossier + locked copy.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { AskOwnerDialog } from "@/components/listing/AskOwnerDialog";
import { DetailSections } from "@/components/listing/DetailSections";
import { HeroMedia } from "@/components/listing/HeroMedia";
import { LeadForm } from "@/components/listing/LeadForm";
import { OpenMiraChip } from "@/components/listing/ListingActions";
import { KeyFacts, ListingHeading } from "@/components/listing/ListingHeading";
import { MobileActionBar } from "@/components/listing/MobileActionBar";
import { OwnerBar } from "@/components/listing/OwnerBar";
import { PhotoLightbox } from "@/components/listing/PhotoLightbox";
import { PriceRail } from "@/components/listing/PriceRail";
import { RoomBrowser } from "@/components/listing/RoomBrowser";
import { ShareButton } from "@/components/listing/ShareButton";
import { SupplyCtaBanner } from "@/components/listing/SupplyCtaBanner";
import { VideoSection } from "@/components/listing/VideoSection";
import { normalizeRefCode, resolveSupplyCtaHref } from "@/components/intake/supply-cta";
import { SiteFooter } from "@/components/site/SiteFooter";
import { SiteHeader } from "@/components/site/SiteHeader";
import { MiraRoot } from "@/components/tour/MiraContext";
import { TourStage } from "@/components/tour/TourStage";
import { getListingPageConfig } from "@/lib/listings/config";
import { COPY_VERSION, getCopy, resolveLocale } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import { getPublishedListing } from "@/lib/listings/loader";
import { buildPageModel } from "@/lib/listings/page-model";
import { buildJsonLd, buildShareMetadata, canonicalUrl, serializeJsonLd, toNextMetadata } from "@/lib/listings/projection";
import { buildQuickChips, prioritizeChips } from "@/lib/listings/quick";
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
  const heroActions = (
    <>
      {view.photos.length ? <a href="#photos" className="btn btn-secondary min-h-[3.25rem] sm:min-h-11">{interpolate(L.media.tab_photos, { count: view.photos.length })}</a> : null}
      {view.video ? <a href="#video" className="btn btn-secondary hidden sm:inline-flex">{L.media.watch_video_cta}</a> : null}
      <ShareButton url={shareUrl} title={view.shareTitle} label={L.media.share_cta} copiedLabel={copy.common.copied} className="btn btn-secondary hidden sm:inline-flex" />
    </>
  );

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
        quick: { section_title: L.quick_answers.section_title },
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

        <main className="mx-auto w-full max-w-6xl flex-1 px-4 pb-20 sm:px-6 sm:pt-6">
          <section aria-label={view.tour ? L.hero.tour_ready_badge : L.sections.gallery_title} data-testid="tour-section">
            {view.tour ? (
              <TourStage
                locale={locale}
                tour={view.tour}
                photos={view.photos.map((p) => ({ id: p.id, label: p.label, view: p.viewId }))}
                toursOrigin={config.toursOrigin}
                tourMode={config.tourMode}
                initialView={initialView}
                title={page.headline}
                supplyCtaHref={supplyHref}
                heroPhotos={heroPhotos}
                photoCount={view.photos.length}
                actions={heroActions}
                copy={{
                  enterWithoutSize: copy.landing.hero.enter_3d_cta,
                  media: L.media,
                  renderCaption: page.renderCaption,
                  openPhoto: copy.hud.open_photo_chip,
                  tourCard: L.tour_card,
                  hud: { eyebrow: copy.hud.eyebrow, jump_to_room_chip: copy.hud.jump_to_room_chip, mira_button_label: copy.hud.mira_button_label },
                  common: { close: copy.common.close, copied: copy.common.copied, cancel: copy.common.cancel },
                  tourReady: L.hero.tour_ready_badge,
                }}
              />
            ) : (
              <>
                <HeroMedia photos={heroPhotos} photoCount={view.photos.length} render={null} copy={{ openPhoto: copy.hud.open_photo_chip, realCaption: L.media.real_photo_caption, viewAll: L.media.view_all_photos }} />
                <div className="mt-3 flex flex-wrap gap-2 sm:mt-4">{heroActions}</div>
              </>
            )}
          </section>

          <div className="mt-6 grid gap-x-14 sm:mt-10 lg:grid-cols-[minmax(0,1fr)_21.5rem]">
            <div className="min-w-0 space-y-5 lg:space-y-7">
              <ListingHeading page={page} planSourceLabel={L.plan_badge.source_label} />
              <KeyFacts page={page} label={L.sections.facts_title} />
            </div>
            <div className="mt-5 min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0">
              <div className="lg:sticky lg:top-[5.5rem]">
                <PriceRail price={page.price} copy={copy} />
              </div>
            </div>

            <div className="mt-12 min-w-0 space-y-14 lg:col-start-1">
              <RoomBrowser rooms={page.rooms} roomsWithoutPhotos={page.roomsWithoutPhotos} tourAvailable={Boolean(view.tour)} renderBadge={L.media.render_3d_badge} copy={copy} />

              {view.video ? (
                <VideoSection
                  video={view.video}
                  copy={{ title: L.sections.video_title, subtitle: L.sections.video_subtitle, noAudio: L.sections.video_no_audio_note, play: L.media.watch_video_cta }}
                />
              ) : null}

              <DetailSections page={page} dimensionCaveat={view.dimensionCaveat} copy={copy} />

              <section aria-labelledby="quick-title" className="rounded-xl bg-paper-2 p-5 sm:p-6" data-testid="quick-answers">
                <h2 id="quick-title" className="font-display text-2xl leading-tight font-semibold">{L.quick_answers.section_title}</h2>
                <p className="mt-1.5 text-[15px] leading-relaxed text-ink-2">{copy.mira.drawer_subtitle}</p>
                <div className="mt-4 flex flex-wrap gap-2">
                  {chips.map((c) => (
                    <OpenMiraChip key={c.key} chip={c.key}>{c.label}</OpenMiraChip>
                  ))}
                </div>
                <p className="mt-3 text-sm text-ink-3">{copy.mira.quota.free_quick_note}</p>
              </section>

              {view.faq.length ? (
                <section aria-labelledby="faq-title">
                  <h2 id="faq-title" className="font-display text-[1.75rem] leading-tight font-semibold">{L.sections.faq_title}</h2>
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
                reportHref={reportHref}
                copy={{
                  report: L.report.link_label,
                  form: L.lead_form,
                  common: {
                    unknown_error: copy.common.unknown_error,
                    network_error: copy.common.network_error,
                    rate_limited: copy.common.rate_limited,
                  },
                }}
              />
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
        photos={view.photos}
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
