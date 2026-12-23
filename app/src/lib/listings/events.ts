/**
 * Tiny same-document event bus so server-rendered islands (fact rows, gallery chips)
 * can open page-level client surfaces (ask-owner dialog, Mira drawer, tour, lightbox)
 * without prop drilling or a page-wide client boundary.
 */

export type ListingEvents = {
  "mirasa:ask-owner": { fieldKey: string | null; label: string | null; text?: string };
  "mirasa:open-mira": { chip?: string };
  "mirasa:tour-jump": { viewId: string };
  "mirasa:open-photo": { photoId: string };
  "mirasa:open-lead": Record<string, never>;
  "mirasa:tour-active": { active: boolean };
};

export type ListingEventName = keyof ListingEvents;

export function emitListingEvent<K extends ListingEventName>(name: K, detail: ListingEvents[K]): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(name, { detail }));
}

export function onListingEvent<K extends ListingEventName>(
  name: K,
  handler: (detail: ListingEvents[K]) => void,
): () => void {
  const listener = (event: Event) => handler((event as CustomEvent<ListingEvents[K]>).detail);
  window.addEventListener(name, listener);
  return () => window.removeEventListener(name, listener);
}
