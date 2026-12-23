/**
 * "Room by room": every original photo, grouped by the physical room it shows, each with
 * its way into the 3D tour. Server component; all photos are in the HTML. A swipeable row
 * on phones, a grid on larger screens.
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { Room } from "@/lib/listings/page-model";
import { JumpToRoomButton, PhotoLink } from "./ListingActions";

function RoomPhotos({ room, wide, openPhoto }: { room: Room; wide: boolean; openPhoto: string }) {
  const n = Math.min(room.photos.length, 3);
  const frame =
    n === 1 ? "" : n === 2 ? "grid grid-cols-2 gap-1" : "grid grid-cols-[1.45fr_1fr] grid-rows-2 gap-1 [&>a:first-child]:row-span-2";
  return (
    <div className={`relative aspect-[4/3] overflow-hidden rounded-xl bg-paper-3 ${wide ? "sm:aspect-[2/1]" : ""} ${frame}`}>
      {room.photos.map((p, i) => (
        <PhotoLink
          key={p.id}
          photoId={p.id}
          href={p.src}
          ariaLabel={interpolate(openPhoto, { label: p.label || room.label })}
          className={`focus-ring block h-full min-h-0 w-full overflow-hidden -outline-offset-2 ${i > 2 ? "sr-only" : ""}`}
        >
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={p.src} alt="" width={p.width} height={p.height} loading="lazy" decoding="async" className="h-full w-full object-cover" />
        </PhotoLink>
      ))}
    </div>
  );
}

export function RoomBrowser({
  rooms,
  roomsWithoutPhotos,
  tourAvailable,
  renderBadge,
  copy,
}: {
  rooms: Room[];
  roomsWithoutPhotos: Room[];
  tourAvailable: boolean;
  renderBadge: string;
  copy: CopyDictionary;
}) {
  const R = copy.listing.room_browser;
  const inTourOnly = tourAvailable ? roomsWithoutPhotos.filter((r) => r.viewId) : [];
  if (!rooms.length && !inTourOnly.length) return null;
  return (
    <section id="photos" aria-labelledby="rooms-title" className="scroll-mt-24" data-testid="room-browser">
      <h2 id="rooms-title" className="font-display text-[1.75rem] leading-tight font-semibold">{R.section_title}</h2>
      <p className="mt-1.5 max-w-[60ch] text-[15px] leading-relaxed text-ink-2">{copy.listing.sections.gallery_subtitle}</p>
      <ul className="no-scrollbar relative -mx-4 mt-5 flex snap-x snap-mandatory scroll-px-4 gap-4 overflow-x-auto px-4 sm:mx-0 sm:grid sm:grid-cols-2 sm:gap-x-5 sm:gap-y-8 sm:overflow-visible sm:px-0">
        {rooms.map((room, i) => {
          const wide = i === 0 && rooms.length % 2 === 1;
          return (
            <li key={room.id} className={`w-[84%] shrink-0 snap-start sm:w-auto ${wide ? "sm:col-span-2" : ""}`} data-room={room.id}>
              <RoomPhotos room={room} wide={wide} openPhoto={copy.hud.open_photo_chip} />
              <div className="mt-2 flex flex-wrap items-center justify-between gap-x-3">
                <h3 className="text-[17px] font-semibold">{room.label}</h3>
                {tourAvailable && room.viewId ? (
                  <JumpToRoomButton viewId={room.viewId} roomLabel={room.label} className="text-link gap-2 text-[15px]">{R.stand_here_cta}</JumpToRoomButton>
                ) : null}
              </div>
            </li>
          );
        })}
      </ul>
      {inTourOnly.length ? (
        <div className="mt-6 flex flex-wrap items-center gap-2" data-testid="rooms-3d-only">
          <span className="mr-1 text-[15px] text-ink-2">{renderBadge}:</span>
          {inTourOnly.map((r) => (
            <JumpToRoomButton key={r.id} viewId={r.viewId!}>{r.label}</JumpToRoomButton>
          ))}
        </div>
      ) : null}
    </section>
  );
}
