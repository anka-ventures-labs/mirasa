"use client";

/**
 * Small pictures under the 3D stage, one per room. With a tour each one enters that room in
 * 3D; without scripts, or without a tour, it opens the photograph.
 */
import { emitListingEvent } from "@/lib/listings/events";
import { CubeIcon } from "./ListingActions";

export type StripRoom = { id: string; label: string; viewId: string | null; photo: { id: string; src: string } };

export function RoomStrip({ rooms, label, hint }: { rooms: StripRoom[]; label: string; hint: string }) {
  if (rooms.length < 2) return null;
  return (
    <ul aria-label={label} className="no-scrollbar relative mt-2 flex gap-2 overflow-x-auto max-sm:px-4" data-testid="room-strip">
      {rooms.map((r) => (
        <li key={r.id} className="w-28 shrink-0 sm:w-auto sm:min-w-0 sm:flex-1">
          <a
            href={r.photo.src}
            title={r.viewId ? hint : undefined}
            data-jump-view={r.viewId ?? undefined}
            onClick={(e) => {
              if (e.metaKey || e.ctrlKey || e.shiftKey) return;
              e.preventDefault();
              if (r.viewId) emitListingEvent("mirasa:tour-jump", { viewId: r.viewId });
              else emitListingEvent("mirasa:open-photo", { photoId: r.photo.id });
            }}
            className="focus-ring group block rounded-md"
          >
            <span className="relative block h-[4.75rem] overflow-hidden rounded-md bg-paper-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={r.photo.src} alt="" loading="lazy" decoding="async" className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-105" />
              {r.viewId ? <span className="absolute right-1 bottom-1 grid size-6 place-items-center rounded bg-walnut/85 text-lamp"><CubeIcon className="size-4" /></span> : null}
            </span>
            <span className="mt-1 block text-sm leading-tight font-medium text-ink-2 group-hover:text-ink">{r.label}</span>
          </a>
        </li>
      ))}
    </ul>
  );
}
