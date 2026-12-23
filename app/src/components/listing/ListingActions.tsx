"use client";

/**
 * Small progressive-enhancement controls used inside server-rendered sections. Links work
 * without JavaScript (to the contact section or the original file) and open the matching
 * page-level surface when scripts run.
 */
import type { ReactNode } from "react";
import { emitListingEvent } from "@/lib/listings/events";

export function CubeIcon({ className = "size-5" }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round">
      <path d="M12 3 3.5 7.5v9L12 21l8.5-4.5v-9zM3.5 7.5 12 12l8.5-4.5M12 12v9" />
    </svg>
  );
}

export function AskOwnerButton({
  fieldKey,
  label,
  text,
  className = "text-link text-[15px]",
  children,
}: {
  fieldKey: string | null;
  label: string | null;
  /** Prefilled question; the visitor can edit it. */
  text?: string | null;
  className?: string;
  children: ReactNode;
}) {
  return (
    <a
      href="#contact"
      onClick={(e) => {
        e.preventDefault();
        emitListingEvent("mirasa:ask-owner", { fieldKey, label, ...(text ? { text } : {}) });
      }}
      data-ask-field={fieldKey ?? ""}
      className={className}
    >
      {children}
      {label ? <span className="sr-only">: {label}</span> : null}
    </a>
  );
}

export function ContactLink({ children, className = "text-link" }: { children: ReactNode; className?: string }) {
  return (
    <a href="#contact" onClick={() => emitListingEvent("mirasa:open-lead", {})} className={className}>
      {children}
    </a>
  );
}

export function JumpToRoomButton({
  viewId,
  children,
  roomLabel,
  className = "btn btn-secondary",
  onBeforeJump,
}: {
  viewId: string;
  children: ReactNode;
  /** Added for screen readers when the visible text does not name the room. */
  roomLabel?: string;
  className?: string;
  onBeforeJump?: () => void;
}) {
  return (
    <button
      type="button"
      onClick={() => {
        onBeforeJump?.();
        emitListingEvent("mirasa:tour-jump", { viewId });
      }}
      data-jump-view={viewId}
      className={className}
    >
      <CubeIcon className="size-[18px] shrink-0" />
      {children}
      {roomLabel ? <span className="sr-only">: {roomLabel}</span> : null}
    </button>
  );
}

export function OpenMiraChip({ chip, children }: { chip: string; children: ReactNode }) {
  return (
    <button type="button" onClick={() => emitListingEvent("mirasa:open-mira", { chip })} className="btn btn-secondary !font-medium">
      {children}
    </button>
  );
}

export function OpenMiraButton({ children, className = "btn btn-secondary w-full" }: { children: ReactNode; className?: string }) {
  return (
    <button type="button" onClick={() => emitListingEvent("mirasa:open-mira", {})} className={className}>
      {children}
    </button>
  );
}

/** A photograph that links to its original file and opens the lightbox when scripts run. */
export function PhotoLink({ photoId, href, ariaLabel, className, children }: { photoId: string; href: string; ariaLabel: string; className?: string; children: ReactNode }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noreferrer"
      aria-label={ariaLabel}
      data-photo-id={photoId}
      onClick={(e) => {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        emitListingEvent("mirasa:open-photo", { photoId });
      }}
      className={className}
    >
      {children}
    </a>
  );
}
