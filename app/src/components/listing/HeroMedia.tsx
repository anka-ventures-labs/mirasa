/**
 * Media grid at the top of a listing. A real photograph leads; the 3D still sits beside it
 * and always says it is a render. Phones show the lead photograph alone so price and facts
 * stay near the top. Used by `TourStage` and, without a tour, directly by the page.
 */
import type { MouseEvent } from "react";
import { interpolate } from "@/lib/listings/interpolate";
import { PhotoLink } from "./ListingActions";

export type HeroPhoto = { id: string; src: string; label: string; width: number; height: number };

const CAPTION = "absolute bottom-3 left-3 rounded-md bg-paper px-2.5 py-1 text-sm font-medium text-ink";

export function HeroMedia({
  photos,
  photoCount,
  render,
  copy,
}: {
  photos: HeroPhoto[];
  photoCount: number;
  render: { src: string; badge: string; caption: string; label: string; href: string; onClick: (e: MouseEvent) => void } | null;
  copy: { openPhoto: string; realCaption: string; viewAll: string };
}) {
  const [lead, second] = photos;
  const side = (render && lead ? 1 : 0) + (second ? 1 : 0);
  const still = (isLead: boolean) =>
    render ? (
      <a
        href={render.href}
        rel="nofollow noreferrer"
        onClick={render.onClick}
        aria-label={`${render.label}. ${render.caption}`}
        className={`focus-ring relative overflow-hidden rounded-xl bg-paper-3 ${isLead ? "aspect-[4/3] sm:aspect-auto lg:row-span-2" : "hidden sm:block"}`}
        data-testid="render-still"
      >
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={render.src} alt="" decoding="async" className="absolute inset-0 h-full w-full object-cover" />
        <span className="absolute top-3 left-3 rounded-md bg-walnut px-2.5 py-1 text-sm font-semibold text-lamp">{render.badge}</span>
        <span className={CAPTION}>{render.caption}</span>
      </a>
    ) : null;

  if (!lead && !render) return null;
  return (
    <div
      className={`-mx-4 grid gap-2 sm:mx-0 sm:h-[25rem] lg:h-[30rem] ${side ? "sm:grid-cols-[2fr_1fr]" : ""} ${side === 2 ? "sm:grid-rows-2" : ""} max-sm:[&_a]:rounded-none`}
      data-testid="hero-media"
    >
      {lead ? (
        <PhotoLink
          photoId={lead.id}
          href={lead.src}
          ariaLabel={interpolate(copy.openPhoto, { label: lead.label })}
          className={`focus-ring relative block aspect-[4/3] max-h-[19rem] w-full overflow-hidden rounded-xl bg-paper-3 sm:aspect-auto sm:max-h-none ${side === 2 ? "sm:row-span-2" : ""}`}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={lead.src} alt={lead.label} width={lead.width} height={lead.height} decoding="async" fetchPriority="high" className="absolute inset-0 h-full w-full object-cover" />
          <span className={CAPTION}>{copy.realCaption}</span>
          {photoCount > 1 ? <span className={`${CAPTION} !right-3 !left-auto sm:hidden`}>1/{photoCount}</span> : null}
        </PhotoLink>
      ) : null}
      {still(!lead)}
      {second ? (
        <PhotoLink
          photoId={second.id}
          href={second.src}
          ariaLabel={interpolate(copy.openPhoto, { label: second.label })}
          className="focus-ring relative hidden overflow-hidden rounded-xl bg-paper-3 sm:block"
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={second.src} alt={second.label} width={second.width} height={second.height} decoding="async" className="absolute inset-0 h-full w-full object-cover" />
          {photoCount > 2 ? <span className={CAPTION}>{interpolate(copy.viewAll, { count: photoCount })}</span> : null}
        </PhotoLink>
      ) : null}
    </div>
  );
}
