/**
 * Photographs at the top of a listing without a 3D tour, and in the account preview. Phones
 * show the first one alone so that price and facts stay near the top.
 */
import { interpolate } from "@/lib/listings/interpolate";
import { PhotoLink } from "./ListingActions";

export type HeroPhoto = { id: string; src: string; label: string; width: number; height: number };

const CAPTION = "absolute bottom-3 left-3 rounded-md bg-paper px-2.5 py-1 text-sm font-medium text-ink";

export function HeroMedia({
  photos,
  photoCount,
  copy,
}: {
  photos: HeroPhoto[];
  photoCount: number;
  copy: { openPhoto: string; realCaption: string; viewAll: string };
}) {
  const [lead, second] = photos;
  if (!lead) return null;
  return (
    <div
      className={`-mx-4 grid gap-2 sm:mx-0 sm:h-[25rem] lg:h-[30rem] ${second ? "sm:grid-cols-[2fr_1fr]" : ""} max-sm:[&_a]:rounded-none`}
      data-testid="hero-media"
    >
      <PhotoLink
          photoId={lead.id}
          href={lead.src}
          ariaLabel={interpolate(copy.openPhoto, { label: lead.label })}
          className={`focus-ring relative block aspect-[4/3] max-h-[19rem] w-full overflow-hidden rounded-xl bg-paper-3 sm:aspect-auto sm:max-h-none`}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={lead.src} alt={lead.label} width={lead.width} height={lead.height} decoding="async" fetchPriority="high" className="absolute inset-0 h-full w-full object-cover" />
          <span className={CAPTION}>{copy.realCaption}</span>
          {photoCount > 1 ? <span className={`${CAPTION} !right-3 !left-auto sm:hidden`}>1/{photoCount}</span> : null}
        </PhotoLink>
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
