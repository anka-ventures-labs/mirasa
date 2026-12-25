"use client";

/**
 * Fixed bottom bar on phones and tablets: price, Mira, book a viewing. It replaces the
 * floating Mira button there, and steps aside for the running tour, the open Mira sheet
 * and the contact form itself.
 */
import { useEffect, useState } from "react";
import { useOptionalMira } from "@/components/tour/MiraContext";
import { ChatIcon } from "@/components/tour/MiraDrawer";
import { emitListingEvent, onListingEvent } from "@/lib/listings/events";

export function MobileActionBar({
  price,
  note,
  copy,
}: {
  price: { headline: string; suffix: string | null };
  note: string | null;
  copy: { mira: string; miraAria: string; book: string };
}) {
  const mira = useOptionalMira();
  const [tourActive, setTourActive] = useState(false);
  const [formVisible, setFormVisible] = useState(false);

  useEffect(() => onListingEvent("mirasa:tour-active", (d) => setTourActive(d.active)), []);
  useEffect(() => {
    const form = document.getElementById("contact");
    if (!form || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver(([entry]) => setFormVisible(Boolean(entry?.isIntersecting)), { rootMargin: "0px 0px -20% 0px" });
    io.observe(form);
    return () => io.disconnect();
  }, []);

  const hidden = tourActive || formVisible || (mira ? mira.drawer !== "closed" : false);
  return (
    <div hidden={hidden} className="fixed inset-x-0 bottom-0 z-30 border-t border-line bg-paper pb-[env(safe-area-inset-bottom)] lg:hidden" data-testid="mobile-action-bar">
      <div className="mx-auto flex max-w-[75rem] items-center gap-2 px-4 py-2.5 sm:px-6">
        <p className="mr-auto min-w-0 leading-tight">
          <span className="font-bold text-clay">{price.headline}{price.suffix}</span>
          {note ? <span className="block text-xs text-warn">{note}</span> : null}
        </p>
        <button type="button" onClick={() => (mira ? mira.openDrawer() : emitListingEvent("mirasa:open-mira", {}))} aria-label={copy.miraAria} className="btn btn-secondary !px-3" data-testid="mobile-mira">
          <ChatIcon />
          {copy.mira}
        </button>
        <a href="#contact" onClick={() => emitListingEvent("mirasa:open-lead", {})} className="btn btn-primary !px-4 whitespace-nowrap" data-testid="mobile-book">
          {copy.book}
        </a>
      </div>
    </div>
  );
}
