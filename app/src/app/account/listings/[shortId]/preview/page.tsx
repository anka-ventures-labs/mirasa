import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AccountShell } from "@/components/account/AccountShell";
import { Description, DetailSections, H2 } from "@/components/listing/DetailSections";
import { HeroMedia } from "@/components/listing/HeroMedia";
import { KeyFacts, ListingHeading } from "@/components/listing/ListingHeading";
import { PhotoLightbox } from "@/components/listing/PhotoLightbox";
import { MoveInCosts, PriceRail } from "@/components/listing/PriceRail";
import { RoomBrowser } from "@/components/listing/RoomBrowser";
import { loadListingPreview } from "@/lib/account/listings";
import { getManageCopy } from "@/lib/account/manage-copy";
import { getListingPageConfig } from "@/lib/listings/config";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { localizedPath } from "@/lib/site/locale";
import { privateMetadata, requireSession } from "../../../_page";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ shortId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ searchParams }: PageProps): Promise<Metadata> {
  const locale = resolveLocale((await searchParams).lang);
  return privateMetadata(getManageCopy(locale).preview_title, locale);
}

/**
 * What the listing's page says, for the people who manage it, in any state. Photographs come
 * through a route that checks the session; there is no tour, no video and no public media
 * address in the HTML (OD-E3).
 */
export default async function ListingPreviewPage({ params, searchParams }: PageProps) {
  const [{ shortId }, sp] = await Promise.all([params, searchParams]);
  const locale = resolveLocale(sp.lang);
  const path = `/account/listings/${encodeURIComponent(shortId)}/preview`;
  const session = await requireSession(path, locale);
  const preview = await loadListingPreview(session.sessionToken, shortId, locale, getListingPageConfig());
  if (!preview) notFound();
  if (preview.short_id !== shortId) redirect(localizedPath(`/account/listings/${preview.short_id}/preview`, locale));

  const copy = getCopy(locale);
  const L = copy.listing;
  const M = getManageCopy(locale);
  const page = preview.page;
  const photos = page?.view.photos ?? [];
  const landscape = photos.filter((p) => p.width >= p.height);
  const hero = [...landscape, ...photos.filter((p) => !landscape.includes(p))].slice(0, 2);
  return (
    <AccountShell locale={locale} localeHref={(target) => localizedPath(path, target)}>
      <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 rounded-xl bg-lamp/45 px-5 py-3" data-testid="preview-bar">
        <p className="min-w-0 flex-1 basis-72 text-[15px]"><strong>{M.preview_title}.</strong> {M.preview_note}</p>
        <a href={localizedPath(`/account/listings/${preview.short_id}`, locale)} className="text-link">{M.question_back}</a>
      </div>
      {page ? (
        <div className="mt-6" data-testid="listing-preview">
          {hero.length ? (
            <HeroMedia photos={hero} photoCount={photos.length} copy={{ openPhoto: copy.hud.open_photo_chip, realCaption: L.media.real_photo_caption, viewAll: L.media.view_all_photos }} />
          ) : page.poster ? (
            <figure className="relative overflow-hidden rounded-xl bg-paper-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={page.poster} alt="" className="aspect-[16/9] w-full object-cover" />
              <figcaption className="absolute top-3 left-3 rounded-md bg-walnut px-2.5 py-1 text-sm font-semibold text-lamp">{M.preview_render}</figcaption>
            </figure>
          ) : null}
          <div className="mt-6 grid gap-x-14 sm:mt-10 lg:grid-cols-[minmax(0,1fr)_21.5rem]">
            <div className="min-w-0 space-y-5 lg:space-y-7">
              <ListingHeading page={page.model} planSourceLabel={L.plan_badge.source_label} />
              <KeyFacts page={page.model} copy={copy} />
              <Description page={page.model} copy={copy} />
              <MoveInCosts moveIn={page.model.price.moveIn} copy={copy} />
            </div>
            <div className="mt-5 min-w-0 lg:col-start-2 lg:row-span-2 lg:row-start-1 lg:mt-0">
              <PriceRail price={page.model.price} copy={copy} interactive={false} />
            </div>
            <div className="mt-12 min-w-0 space-y-14 lg:col-start-1">
              <RoomBrowser rooms={page.model.rooms} roomsWithoutPhotos={[]} tourAvailable={false} renderBadge={L.media.render_3d_badge} copy={copy} />
              <DetailSections page={page.model} dimensionCaveat={page.view.dimensionCaveat} copy={copy} interactive={false} />
              {page.view.faq.length ? (
                <section aria-labelledby="faq-title">
                  <h2 id="faq-title" className={H2}>{L.sections.faq_title}</h2>
                  <dl className="mt-3 border-b border-line">
                    {page.view.faq.map((q) => (
                      <div key={q.id} className="border-t border-line py-4">
                        <dt className="font-semibold">{q.question}</dt>
                        <dd className="mt-1 text-ink-2">{q.answer}</dd>
                      </div>
                    ))}
                  </dl>
                </section>
              ) : null}
            </div>
          </div>
          <PhotoLightbox photos={photos} initialPhotoId={null} tourAvailable={false} copy={{ title: L.sections.gallery_title, close: copy.common.close, openPhoto: copy.hud.open_photo_chip, jumpToRoom: copy.hud.jump_to_room_chip }} />
        </div>
      ) : (
        <div className="mt-8 max-w-2xl" data-testid="preview-empty">
          <h1 className="font-display text-3xl leading-tight font-semibold text-balance">{preview.title}</h1>
          <p className="mt-3 text-[17px] leading-relaxed text-ink-2">{M.preview_empty}</p>
        </div>
      )}
    </AccountShell>
  );
}
