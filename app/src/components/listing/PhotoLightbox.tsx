"use client";

/**
 * Page lightbox for original photos. Tiles anywhere on the page (`PhotoLink`), Mira's
 * `open_photo` effect and `?photo=` deep links all open it through one page event. It is
 * a native modal <dialog>: focus stays inside, Esc closes, focus returns to the opener.
 * Arrow keys and swipe move between photos.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { interpolate } from "@/lib/listings/interpolate";
import { onListingEvent } from "@/lib/listings/events";
import type { PhotoView } from "@/lib/listings/view-model";
import { JumpToRoomButton } from "./ListingActions";

export type PhotoLightboxProps = {
  photos: Array<Pick<PhotoView, "id" | "src" | "label" | "viewId" | "viewLabel">>;
  initialPhotoId: string | null;
  tourAvailable: boolean;
  copy: {
    title: string;
    close: string;
    openPhoto: string; // hud.open_photo_chip "View original photo: {label}"
    jumpToRoom: string; // hud.jump_to_room_chip "See {room} in 3D"
  };
};

export function PhotoLightbox({ photos, initialPhotoId, tourAvailable, copy }: PhotoLightboxProps) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const swipeX = useRef<number | null>(null);
  const [index, setIndex] = useState<number | null>(null);

  const open = useCallback(
    (i: number, opener?: HTMLElement | null) => {
      if (i < 0 || i >= photos.length) return;
      openerRef.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
      setIndex(i);
      const d = dialogRef.current;
      if (d && !d.open) d.showModal();
    },
    [photos.length],
  );

  const close = useCallback(() => dialogRef.current?.close(), []);
  const step = useCallback(
    (delta: number) => setIndex((i) => (i === null ? i : (i + delta + photos.length) % photos.length)),
    [photos.length],
  );

  // Mira `open_photo` effects and `?photo=` deep links open the page lightbox (§4.6).
  useEffect(
    () =>
      onListingEvent("mirasa:open-photo", ({ photoId }) => {
        const i = photos.findIndex((p) => p.id === photoId);
        if (i >= 0) open(i);
      }),
    [photos, open],
  );
  useEffect(() => {
    if (!initialPhotoId) return;
    const i = photos.findIndex((p) => p.id === initialPhotoId);
    if (i >= 0) open(i, null);
    // Deep link only on first load.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!photos.length) return null;
  const current = index === null ? null : photos[index];
  const prev = index === null ? null : photos[(index - 1 + photos.length) % photos.length];
  const next = index === null ? null : photos[(index + 1) % photos.length];

  return (
    <dialog
        ref={dialogRef}
        onClose={() => {
          setIndex(null);
          const opener = openerRef.current;
          openerRef.current = null;
          if (opener?.isConnected) opener.focus({ preventScroll: true });
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowRight") step(1);
          if (e.key === "ArrowLeft") step(-1);
        }}
        onClick={(e) => {
          if (e.target === e.currentTarget) close();
        }}
        aria-label={current?.label ?? copy.title}
        className="m-0 h-dvh max-h-none w-screen max-w-none bg-[#17110e] p-0 text-paper "
        data-testid="lightbox"
      >
        {current ? (
          <div
            className="flex h-full flex-col px-[max(0.75rem,env(safe-area-inset-left))] pt-[max(0.75rem,env(safe-area-inset-top))] pb-[max(0.75rem,env(safe-area-inset-bottom))]"
            onPointerDown={(e) => {
              swipeX.current = e.clientX;
            }}
            onPointerUp={(e) => {
              if (swipeX.current === null) return;
              const dx = e.clientX - swipeX.current;
              swipeX.current = null;
              if (Math.abs(dx) > 50) step(dx < 0 ? 1 : -1);
            }}
          >
            <div className="flex items-center gap-3">
              <p className="min-w-0 flex-1 truncate text-[15px] font-semibold">{current.label}</p>
              <p className="text-sm text-paper/80 tabular-nums" aria-hidden>
                {index! + 1} / {photos.length}
              </p>
              <button
                type="button"
                onClick={close}
                autoFocus
                className="inline-flex h-11 items-center rounded-[10px] border border-paper/40 px-4 text-[15px] font-semibold hover:bg-paper/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-paper"
                data-testid="lightbox-close"
              >
                {copy.close}
              </button>
            </div>
            <figure className="relative flex min-h-0 flex-1 items-center justify-center py-3">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={current.src} alt={current.label} className="max-h-full max-w-full rounded-lg object-contain select-none" draggable={false} />
            </figure>
            <div className="flex items-center justify-between gap-2">
              <button
                type="button"
                onClick={() => step(-1)}
                aria-label={prev ? interpolate(copy.openPhoto, { label: prev.label }) : undefined}
                className="grid size-11 place-items-center rounded-[10px] border border-paper/40 hover:bg-paper/10 focus-visible:outline-2 focus-visible:outline-paper"
              >
                <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2"><path d="m15 5-7 7 7 7" /></svg>
              </button>
              {tourAvailable && current.viewId && current.viewLabel ? (
                <JumpToRoomButton viewId={current.viewId} className="btn bg-paper text-ink hover:bg-paper-2" onBeforeJump={close}>
                  {interpolate(copy.jumpToRoom, { room: current.viewLabel })}
                </JumpToRoomButton>
              ) : (
                <span />
              )}
              <button
                type="button"
                onClick={() => step(1)}
                aria-label={next ? interpolate(copy.openPhoto, { label: next.label }) : undefined}
                className="grid size-11 place-items-center rounded-[10px] border border-paper/40 hover:bg-paper/10 focus-visible:outline-2 focus-visible:outline-paper"
              >
                <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2"><path d="m9 5 7 7-7 7" /></svg>
              </button>
            </div>
          </div>
        ) : null}
      </dialog>
  );
}
