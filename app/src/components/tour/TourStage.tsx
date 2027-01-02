"use client";

/**
 * 3D walkthrough stage (§4.2 boot sequence, §2.6 "never auto-boot").
 *
 * Server-rendered as the page's media hero: real photographs lead, the 3D still is always
 * labelled as a render, and "Enter 3D tour" is the primary action. Nothing from the Godot
 * bundle is requested until the visitor taps: probe (WebGL2, in-app WebView) → disclose (size; metered confirm)
 * → mount the iframe with the bridge listener registered first → progress → fallback.
 * The running tour is a window of its own over the whole page, on every screen size. The
 * page stays as it was underneath, and closing the tour returns to the same place.
 * Without JavaScript the Enter button is a plain link to the standalone tour.
 */
import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from "react";
import { createPortal } from "react-dom";
import type { CommonCopy, HudCopy, ListingCopy } from "@/lib/listings/copy";
import { emitListingEvent, onListingEvent } from "@/lib/listings/events";
import type { Locale } from "@/lib/listings/schema";
import { interpolate } from "@/lib/listings/interpolate";
import type { TourMode } from "@/lib/listings/config";
import { CubeIcon } from "@/components/listing/ListingActions";
import { TourBridgeHost } from "./TourBridgeHost";
import { useOptionalMira } from "./MiraContext";

type Phase = "poster" | "webview" | "confirm" | "unsupported" | "loading" | "running" | "lost" | "failed";

export type TourStageProps = {
  locale: Locale;
  tour: { src: string; sizeMb: number | null; views: Array<{ id: string; label: string }>; poster: string | null; still: string | null };
  photos: Array<{ id: string; label: string; view: string | null }>;
  toursOrigin: string;
  tourMode: TourMode;
  initialView: string | null;
  title: string;
  /**
   * Supply CTA target (`/create?ref=…`, §8.4 C5). When set, the framed HUD may show
   * its CTA (`features.cta`) and a `tour.ui { event: "cta_click" }` opens it. When
   * absent the HUD shows no CTA; standalone tours never show one (bridge §1.2).
   * With `copy.supplyCta` the tour window's own top bar links there too.
   */
  supplyCtaHref?: string | null;
  /** Start right away: the visitor chose "enter 3D" on the page they came from. */
  autoEnter?: boolean;
  copy: {
    stage: { title: string; note: string; enter: string };
    media: Pick<ListingCopy["media"], "render_3d_badge" | "real_photo_caption">;
    renderCaption: string;
    tourCard: ListingCopy["tour_card"];
    hud: Pick<HudCopy, "eyebrow" | "jump_to_room_chip" | "mira_button_label">;
    common: Pick<CommonCopy, "close" | "copied" | "cancel">;
    tourReady: string;
    /** Top bar link to `supplyCtaHref`; `shortLabel` replaces `label` on phones. No copy, no link. */
    supplyCta?: { label: string; shortLabel?: string };
  };
};

const LOAD_TIMEOUT_MS = 60_000;

function isInAppWebView(ua: string): boolean {
  return /\b(Zalo|FBAN|FBAV|FB_IAB|FBIOS|Instagram|TikTok|musical_ly|BytedanceWebview|Line\/)/i.test(ua);
}

function supportsWebGL2(): boolean {
  try {
    const canvas = document.createElement("canvas");
    return Boolean(canvas.getContext("webgl2"));
  } catch {
    return false;
  }
}

type NetInfo = { saveData?: boolean; effectiveType?: string; type?: string };
/** Why to ask before a large download: the visitor pays for data, or the link is slow. */
function downloadConcern(): "metered" | "slow" | null {
  const c = (navigator as Navigator & { connection?: NetInfo }).connection;
  if (!c) return null;
  if (c.saveData || c.type === "cellular") return "metered";
  return ["slow-2g", "2g", "3g"].includes(c.effectiveType ?? "") ? "slow" : null;
}

/** The tour reads `?lang`; every other parameter on the published URL is kept. */
export function withTourLocale(src: string, locale: Locale): string {
  const [beforeHash = "", ...hash] = src.split("#");
  const cut = beforeHash.indexOf("?");
  const path = cut < 0 ? beforeHash : beforeHash.slice(0, cut);
  const params = new URLSearchParams(cut < 0 ? "" : beforeHash.slice(cut + 1));
  params.set("lang", locale);
  return `${path}?${params.toString()}${hash.length ? `#${hash.join("#")}` : ""}`;
}

/** Only same-origin paths or http(s) URLs are navigable from a HUD signal. */
export function safeSupplyHref(href: string | null | undefined): string | null {
  if (typeof href !== "string") return null;
  const value = href.trim();
  if (!value || value.length > 512) return null;
  if (value.startsWith("/") && !value.startsWith("//") && !/[\u0000-\u001f\\]/.test(value)) return value;
  return /^https?:\/\/[^\s]+$/i.test(value) ? value : null;
}

/** The tour window's top bar link for visitors who want a 3D tour of their own home. */
export function TourSupplyCta({ href, copy }: { href: string | null | undefined; copy: TourStageProps["copy"]["supplyCta"] }) {
  const supplyHref = safeSupplyHref(href);
  if (!supplyHref || !copy?.label) return null;
  const external = /^https?:\/\//i.test(supplyHref) ? { target: "_blank", rel: "noopener noreferrer" } : {};
  return (
    <a
      href={supplyHref}
      {...external}
      data-testid="tour-shell-supply-cta"
      className="inline-flex h-11 shrink-0 items-center rounded-[10px] bg-lamp px-3 text-[14px] font-semibold whitespace-nowrap text-ink hover:bg-lamp/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-lamp sm:px-4 sm:text-[15px]"
    >
      {copy.shortLabel ? (
        <>
          <span className="sm:hidden">{copy.shortLabel}</span>
          <span className="hidden sm:inline">{copy.label}</span>
        </>
      ) : copy.label}
    </a>
  );
}

export function TourStage({ locale, tour, photos, toursOrigin, tourMode, initialView, title, supplyCtaHref, autoEnter = false, copy }: TourStageProps) {
  const mira = useOptionalMira();
  // The context value changes on every drawer update; lifecycle code reads it via a ref
  // so a drawer toggle never tears down the running tour.
  const miraRef = useRef(mira);
  miraRef.current = mira;
  const supplyHref = safeSupplyHref(supplyCtaHref);
  const supplyHrefRef = useRef(supplyHref);
  supplyHrefRef.current = supplyHref;
  const [phase, setPhase] = useState<Phase>("poster");
  const [concern, setConcern] = useState<"metered" | "slow">("metered");
  const [mountKey, setMountKey] = useState(0);
  const [bridgeReady, setBridgeReady] = useState(false);
  const [copied, setCopied] = useState(false);
  const hostRef = useRef<TourBridgeHost | null>(null);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const pendingViewRef = useRef<string | null>(null);
  const meteredConfirmedRef = useRef(false);
  const webviewOverrideRef = useRef(false);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const posterRef = useRef<HTMLDivElement>(null);
  const shellRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<HTMLElement | null>(null);
  const enterRef = useRef<HTMLAnchorElement>(null);
  const T = copy.tourCard;
  const sizeMb = tour.sizeMb;
  const tourSrc = withTourLocale(tour.src, locale);
  const active = phase === "loading" || phase === "running";
  const viewIds = tour.views.map((v) => v.id);
  const initialLabel = initialView ? tour.views.find((v) => v.id === initialView)?.label ?? null : null;

  // Hydration-time probe: in-app WebViews default to photos/video (§4.2.1).
  useEffect(() => {
    if (isInAppWebView(navigator.userAgent)) setPhase((p) => (p === "poster" ? "webview" : p));
  }, []);

  const teardown = useCallback(() => {
    if (timeoutRef.current) clearTimeout(timeoutRef.current);
    timeoutRef.current = null;
    hostRef.current?.destroy();
    hostRef.current = null;
    miraRef.current?.registerBridge(null);
    setBridgeReady(false);
  }, []);

  const mount = useCallback(() => {
    teardown();
    setPhase("loading");
    setMountKey((k) => k + 1);
  }, [teardown]);

  const enter = useCallback(
    (opts?: { viewId?: string; force?: boolean }) => {
      if (opts?.viewId) pendingViewRef.current = opts.viewId;
      if (phase === "loading" || phase === "running") return;
      if (phase === "webview" && !opts?.force && !webviewOverrideRef.current) return;
      if (opts?.force) webviewOverrideRef.current = true;
      const from = document.activeElement;
      openerRef.current = from instanceof HTMLElement && from !== document.body ? from : null;
      if (!supportsWebGL2()) {
        setPhase("unsupported");
        return;
      }
      const why = meteredConfirmedRef.current ? null : downloadConcern();
      if (why && sizeMb) {
        setConcern(why);
        setPhase("confirm");
        return;
      }
      mount();
    },
    [phase, mount, sizeMb],
  );

  // Jump requests from gallery/video/Mira chips: boot on that tap, then jump (§4.6).
  useEffect(
    () =>
      onListingEvent("mirasa:tour-jump", ({ viewId }) => {
        if (!viewIds.includes(viewId)) return;
        const host = hostRef.current;
        if (host && (phase === "running" || phase === "loading")) {
          pendingViewRef.current = null; // This is the newer wish. The bridge keeps it until the tour is ready.
          void host.jump(viewId);
          return;
        }
        enter({ viewId, force: true });
      }),
    [enter, phase, viewIds],
  );

  // Tell the page (and the drawer portal) whether the tour is on screen.
  useEffect(() => {
    miraRef.current?.setTourActive(active);
    emitListingEvent("mirasa:tour-active", { active });
  }, [active]);

  // The tour covers the page: the page neither scrolls nor takes the focus behind it. A
  // native dialog opened from Mira lies above the tour and keeps its own focus.
  useEffect(() => {
    if (!active) return;
    const root = document.documentElement;
    const prev = root.style.overflow;
    root.style.overflow = "hidden";
    const inside = (el: EventTarget | null) =>
      el instanceof Element && (shellRef.current?.contains(el) || el.closest("dialog[open]") !== null);
    const keepFocus = (e: FocusEvent) => {
      if (!inside(e.target)) shellRef.current?.focus();
    };
    if (!inside(document.activeElement)) shellRef.current?.focus();
    document.addEventListener("focusin", keepFocus);
    return () => {
      document.removeEventListener("focusin", keepFocus);
      root.style.overflow = prev;
    };
  }, [active]);

  // A question or a failure is told on the page, wherever the visitor asked for the tour.
  useEffect(() => {
    if (phase === "confirm" || phase === "unsupported" || phase === "lost" || phase === "failed") {
      posterRef.current?.scrollIntoView({ block: "nearest" });
    }
  }, [phase]);

  useEffect(() => {
    const m = miraRef.current;
    m?.registerTourFocus(() => iframeRef.current?.focus());
    return () => m?.registerTourFocus(null);
  }, []);

  useEffect(() => () => teardown(), [teardown]);

  // Somebody who tapped "enter 3D" on another page has already chosen; do not ask twice. The
  // parameter leaves the address, so a shared link or a reload opens the page, not a download.
  const autoRef = useRef(autoEnter);
  useEffect(() => {
    if (!autoRef.current) return;
    autoRef.current = false;
    const url = new URL(window.location.href);
    url.searchParams.delete("enter");
    window.history.replaceState(window.history.state, "", url);
    if (!isInAppWebView(navigator.userAgent)) enter(initialView ? { viewId: initialView } : undefined);
  }, [enter, initialView]);

  // Ref callback: the bridge listener exists before the frame has a src (§3.1).
  const attachFrame = useCallback(
    (el: HTMLIFrameElement | null) => {
      iframeRef.current = el;
      if (!el) return;
      const parentOrigin = window.location.origin;
      const expectedOrigin = tourMode === "mock" ? parentOrigin : toursOrigin;
      const host = new TourBridgeHost({
        toursOrigin: expectedOrigin,
        locale,
        features: { mira: Boolean(miraRef.current), cta: Boolean(supplyHrefRef.current) },
        knownViews: viewIds,
        knownPhotos: photos.map((p) => p.id),
        handlers: {
          onReady: () => {
            setBridgeReady(true);
            setPhase("running");
            if (timeoutRef.current) clearTimeout(timeoutRef.current);
            const pending = pendingViewRef.current;
            pendingViewRef.current = null;
            if (pending) void host.jump(pending);
          },
          onUi: (ui) => {
            if (ui.event === "mira_button") {
              const current = miraRef.current;
              if (current?.drawer === "closed") current.openDrawer();
              else current?.returnToTour();
            } else if (ui.event === "cta_click") {
              // The HUD only offers the CTA when `features.cta` was granted; ignore it otherwise.
              const href = supplyHrefRef.current;
              if (!href) return;
              if (/^https?:/i.test(href)) window.open(href, "_blank", "noopener,noreferrer");
              else window.location.assign(href);
            }
          },
          onError: (code) => {
            teardown();
            setPhase(code === "webgl_lost" ? "lost" : "failed");
          },
        },
      });
      host.attach(el);
      hostRef.current = host;
      miraRef.current?.registerBridge(host);
      timeoutRef.current = setTimeout(() => {
        // The frame never loaded at all: fall back with a retry.
        if (!el.dataset.loaded) {
          teardown();
          setPhase("failed");
        }
      }, LOAD_TIMEOUT_MS);
      if (tourMode === "mock") {
        void import("./mock-tour").then(({ buildMockTourDocument }) => {
          if (iframeRef.current === el) {
            el.srcdoc = buildMockTourDocument({ parentOrigin, views: tour.views, photos });
          }
        });
      } else {
        el.src = tourSrc;
      }
    },
    // mountKey forces a fresh instance (fresh nonce) per mount.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [mountKey],
  );

  const onFrameLoad = () => {
    const el = iframeRef.current;
    if (el) el.dataset.loaded = "1";
    // The current HUD has no loader callback; the frame's own boot UI takes over.
    setPhase((p) => (p === "loading" ? "running" : p));
  };

  const exit = () => {
    teardown();
    mira?.closeDrawer({ restoreFocus: false });
    setPhase(webviewOverrideRef.current || !isInAppWebView(navigator.userAgent) ? "poster" : "webview");
    const opener = openerRef.current;
    openerRef.current = null;
    requestAnimationFrame(() => (opener?.isConnected ? opener : enterRef.current)?.focus({ preventScroll: true }));
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(window.location.href);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard blocked: the URL bar still works */
    }
  };

  const drawerOpenHere = mira?.drawer !== "closed" && mira?.tourActive;
  const drawerClosed = !mira || mira.drawer === "closed";

  // ------------------------------------------------------------------ active (iframe)
  // Esc inside the frame belongs to the tour (it frees the pointer and closes the tour's own panels).
  const onShellKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && drawerClosed) exit();
  };
  const tourWindow = active
    ? createPortal(
      <div
        ref={shellRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        onKeyDown={onShellKeyDown}
        data-testid="tour-shell"
        data-phase={phase}
        className="fixed inset-0 z-50 flex flex-col bg-[#17110e] outline-none"
      >
        <div className="flex min-h-14 shrink-0 items-center gap-2 px-3 pt-[env(safe-area-inset-top)] text-paper sm:gap-3 min-[900px]:px-5">
          <span className="min-w-0 flex-1 truncate text-sm text-paper/80">{title}</span>
          {mira && mira.drawer === "closed" && (!bridgeReady || tourMode === "mock") ? (
            <button
              type="button"
              onClick={() => mira.openDrawer()}
              data-testid="mira-launcher-tour"
              className="inline-flex h-11 shrink-0 items-center gap-2 rounded-[10px] bg-paper px-3 text-[15px] font-semibold whitespace-nowrap text-ink hover:bg-paper-3 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-paper sm:px-4"
            >
              {copy.hud.mira_button_label}
            </button>
          ) : null}
          <TourSupplyCta href={supplyHref} copy={copy.supplyCta} />
          <button
            type="button"
            onClick={exit}
            className="inline-flex h-11 shrink-0 items-center rounded-[10px] border border-paper/40 px-3 text-[15px] font-semibold whitespace-nowrap text-paper hover:bg-paper/10 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-paper sm:px-4"
            data-testid="tour-exit"
          >
            {copy.common.close}
          </button>
        </div>
        <div className="relative flex min-h-0 flex-1">
          <div className="relative min-w-0 flex-1">
            <iframe
              key={mountKey}
              ref={attachFrame}
              title={copy.tourReady}
              onLoad={onFrameLoad}
              referrerPolicy="no-referrer"
              allow="fullscreen; gamepad; xr-spatial-tracking"
              sandbox={tourMode === "mock" ? "allow-scripts allow-same-origin" : "allow-scripts allow-same-origin allow-pointer-lock"}
              className="absolute inset-0 h-full w-full border-0 bg-[#17110e]"
              data-testid="tour-iframe"
              data-bridge={bridgeReady ? "ready" : "pending"}
            />
            {phase === "loading" ? (
              <div className="pointer-events-none absolute inset-0 grid place-items-center bg-[#17110e]/85 text-center text-paper" role="status">
                <div>
                  <span aria-hidden className="mx-auto mb-4 block size-8 animate-spin rounded-full border-2 border-paper/20 border-t-paper" />
                  <p className="text-base font-semibold">{T.loading_label}</p>
                  <p className="mt-1 text-sm text-paper/80">{T.loading_sublabel}</p>
                </div>
              </div>
            ) : null}
          </div>
          {/* Drawer portal target: docked 380px column on desktop, right overlay on mobile. */}
          <div ref={mira?.setTourSlot} data-testid="tour-drawer-slot" className={drawerOpenHere ? "absolute inset-0 z-10 flex justify-end min-[900px]:static min-[900px]:w-[min(380px,45%)]" : "contents"} />
        </div>
      </div>,
      document.body,
    )
    : null;

  // ------------------------------------------------------------------ media hero / states
  const message =
    phase === "webview"
      ? { title: T.webview_notice_title, body: T.webview_notice_body }
      : phase === "unsupported"
        ? { title: T.webgl_unsupported_title, body: T.webgl_unsupported_body }
        : phase === "lost"
          ? { title: T.webgl_lost_title, body: T.webgl_lost_body }
          : phase === "confirm"
            ? concern === "slow"
              ? { title: T.slow_connection_title, body: interpolate(T.slow_connection_body, { sizeMb }) }
              : { title: T.metered_confirm_title, body: interpolate(T.metered_confirm_body, { sizeMb }) }
            : null;
  const canEnter = phase === "poster" || phase === "failed";
  const onEnter = (e: MouseEvent) => {
    e.preventDefault();
    enter(initialView && initialLabel ? { viewId: initialView } : undefined);
  };
  const picture = tour.still ?? tour.poster;
  const enterHref = tourMode === "mock" ? "#tour" : tourSrc;

  return (
    <div ref={posterRef} id="tour" data-testid="tour-poster" data-phase={phase} className="scroll-mt-20">
      <div className="relative h-[21rem] overflow-hidden bg-walnut sm:h-[26rem] sm:rounded-t-lg lg:h-[30rem]">
        {picture ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={picture} alt={tour.still ? copy.renderCaption : copy.media.real_photo_caption} decoding="async" fetchPriority="high" className="absolute inset-0 h-full w-full object-cover" data-testid={tour.still ? "render-still" : "stage-photo"} />
        ) : null}
        <span className="absolute top-3 left-3 rounded-md bg-lamp px-2.5 py-1 text-sm font-semibold text-walnut">{tour.still ? copy.media.render_3d_badge : copy.media.real_photo_caption}</span>
        <div className="absolute inset-x-0 bottom-0 grid items-center gap-x-5 gap-y-2.5 bg-walnut/92 px-4 py-3.5 text-paper sm:grid-cols-[1fr_auto] sm:px-5">
          <div>
            <p className="text-lg leading-snug font-semibold">{copy.stage.title}</p>
            {sizeMb ? <p className="text-sm leading-snug text-paper/80">{interpolate(copy.stage.note, { size: sizeMb })}</p> : null}
          </div>
          {canEnter ? (
            <a ref={enterRef} href={enterHref} rel="nofollow noreferrer" onClick={onEnter} data-testid="tour-enter" className="btn btn-primary min-h-[3.25rem] !px-6 text-[17px] focus-visible:!outline-paper">
              <CubeIcon />
              {phase === "failed" ? T.retry_cta : initialLabel ? interpolate(copy.hud.jump_to_room_chip, { room: initialLabel }) : copy.stage.enter}
            </a>
          ) : null}
        </div>
      </div>

      {message ? (
        <div className="border-x border-line bg-paper-3 p-4 max-sm:border-x-0 sm:p-5" role={phase === "confirm" ? "alertdialog" : "status"} aria-label={message.title} aria-live="polite">
          <p className="font-semibold">{message.title}</p>
          <p className="mt-1 text-[15px] leading-relaxed text-ink-2">{message.body}</p>
          <div className="mt-3 flex flex-wrap gap-2">
            {phase === "confirm" ? (
              <>
                <button
                  type="button"
                  onClick={() => {
                    meteredConfirmedRef.current = true;
                    mount();
                  }}
                  className="btn btn-primary"
                >
                  {T.metered_confirm_cta}
                </button>
                <button type="button" onClick={() => setPhase("poster")} className="btn btn-secondary">{copy.common.cancel}</button>
              </>
            ) : null}
            {phase === "webview" ? (
              <>
                <button type="button" onClick={copyLink} className="btn btn-primary">{copied ? copy.common.copied : T.webview_copy_link}</button>
                <button type="button" onClick={() => enter({ force: true })} className="btn btn-secondary">{T.webview_try_3d}</button>
              </>
            ) : null}
            {phase === "lost" ? (
              <button type="button" onClick={() => mount()} className="btn btn-primary">{T.retry_cta}</button>
            ) : null}
          </div>
        </div>
      ) : null}
      {tourWindow}
    </div>
  );
}
