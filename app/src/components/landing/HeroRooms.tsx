/**
 * The enfilade: real photographs stepping down in height along a shared floor line, like
 * doorways seen one behind another. Each opens the listing at that room's tour stop.
 */
import type { Room } from "@/lib/listings/page-model";
import type { Locale } from "@/lib/listings/schema";
import { localizedPath } from "@/lib/site/locale";

/** Width share and height of each opening, nearest first (phone height, desktop height). */
const OPENINGS = [
  "w-[72vw] h-[19rem] sm:w-[36%] lg:h-[27rem]",
  "w-[46vw] h-[16.5rem] sm:w-[20%] lg:h-[22.5rem]",
  "w-[42vw] h-[14.5rem] sm:w-[16.5%] lg:h-[19rem]",
  "w-[38vw] h-[13rem] sm:w-[14.5%] lg:h-[16.25rem]",
  "w-[34vw] h-[11.75rem] sm:w-[13%] lg:h-[14rem]",
];

export function HeroRooms({ rooms, listingPath, locale, caption, label }: { rooms: Room[]; listingPath: string; locale: Locale; caption: string; label: string }) {
  // The balcony photograph looks straight down; it reads badly as a doorway.
  const picks = rooms.filter((r) => r.photos.length && r.id !== "balcony").slice(0, OPENINGS.length);
  if (!picks.length) return null;
  return (
    <nav aria-label={label} className="mx-auto mt-9 max-w-6xl sm:mt-12 sm:px-6" data-testid="hero-rooms">
      <ul className="no-scrollbar flex snap-x scroll-px-4 items-end gap-2 overflow-x-auto px-4 sm:overflow-visible sm:px-0 lg:gap-2.5">
        {picks.map((room, i) => {
          const photo = room.photos[0]!;
          return (
            <li key={room.id} className={`${OPENINGS[i]} shrink-0 snap-start sm:shrink`}>
              <a
                href={localizedPath(room.viewId ? `${listingPath}?view=${room.viewId}` : listingPath, locale)}
                className="focus-ring group flex h-full flex-col rounded-lg"
              >
                <span className="relative block min-h-0 flex-1 overflow-hidden rounded-t-lg bg-paper-3">
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img src={photo.src} alt="" width={photo.width} height={photo.height} decoding="async" fetchPriority={i === 0 ? "high" : "auto"} className="absolute inset-0 h-full w-full object-cover transition-transform duration-500 group-hover:scale-[1.03]" />
                  {i === 0 ? <span className="absolute bottom-3 left-3 rounded-md bg-paper px-2.5 py-1 text-sm font-medium">{caption}</span> : null}
                </span>
                <span className="block h-14 border-t-[3px] border-walnut pt-2 text-[15px] leading-tight font-medium group-hover:underline group-hover:underline-offset-4">{room.label}</span>
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}
