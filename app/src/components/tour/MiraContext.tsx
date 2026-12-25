"use client";

/**
 * Page-level Mira + tour coordination (§4.1, §4.4, §4.5).
 *
 * The conversation lives here, mounted once for the page, so entering or leaving the
 * tour never resets it. The drawer UI is portalled into the tour stage while the tour
 * runs (so it sits inside the tour wrapper) and into `document.body` otherwise.
 * Host pause reasons are derived here and pushed to whichever bridge is registered.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { completeAccountSignup, getAccountSession, type AccountSession } from "@/lib/listings/client-api";
import { onListingEvent } from "@/lib/listings/events";
import type { TourBridgeHost } from "./TourBridgeHost";
import { RESUME_KEY, type MiraChatProps, type MiraConversation, type Turn } from "./MiraChat";
import { MiraDrawer } from "./MiraDrawer";

export type DrawerState = "closed" | "half" | "full";

type MiraContextValue = {
  drawer: DrawerState;
  openDrawer: (opts?: { chip?: string }) => void;
  closeDrawer: (opts?: { restoreFocus?: boolean }) => void;
  setDrawer: (s: DrawerState) => void;
  tourActive: boolean;
  setTourActive: (active: boolean) => void;
  registerBridge: (host: TourBridgeHost | null) => void;
  registerTourFocus: (fn: (() => void) | null) => void;
  setTourSlot: (el: HTMLElement | null) => void;
  setChatFocus: (focused: boolean) => void;
  returnToTour: () => void;
  pendingChip: string | null;
  consumePendingChip: () => void;
  /** The chat box on the page is on screen, so the floating button is not needed. */
  boxVisible: boolean;
  setBoxVisible: (visible: boolean) => void;
};

const MiraCtx = createContext<MiraContextValue | null>(null);
/** Apart from the rest: it changes on every keystroke, and only the chat reads it. */
const MiraConversationCtx = createContext<{ props: MiraChatProps; conversation: MiraConversation } | null>(null);

export function useMiraConversation() {
  const ctx = useContext(MiraConversationCtx);
  if (!ctx) throw new Error("useMiraConversation must be used inside <MiraRoot>");
  return ctx;
}

export function useMira(): MiraContextValue {
  const ctx = useContext(MiraCtx);
  if (!ctx) throw new Error("useMira must be used inside <MiraRoot>");
  return ctx;
}

export function useOptionalMira(): MiraContextValue | null {
  return useContext(MiraCtx);
}

export type MiraRootProps = MiraChatProps & { children: ReactNode };

export function MiraRoot({ children, ...chatProps }: MiraRootProps) {
  const [drawer, setDrawer] = useState<DrawerState>("closed");
  const [tourActive, setTourActive] = useState(false);
  const [tourSlot, setTourSlot] = useState<HTMLElement | null>(null);
  const [mounted, setMounted] = useState(false);
  const [pendingChip, setPendingChip] = useState<string | null>(null);
  const [chatFocused, setChatFocused] = useState(false);
  const [boxVisible, setBoxVisible] = useState(false);
  const [turns, setTurns] = useState<Turn[]>([]);
  const [text, setText] = useState("");
  const [draftSaved, setDraftSaved] = useState(false);
  // Signed-in state for LC2 chat (B2). `null` until first checked; checked lazily on
  // the first drawer open so visitors who never open Mira cost no request.
  const [session, setSession] = useState<AccountSession | null>(null);
  const [chatRemaining, setChatRemaining] = useState<number | null>(null);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const sessionLoading = useRef(false);
  const { locale, slug } = chatProps;

  const refreshSession = useCallback(async () => {
    if (sessionLoading.current) return;
    sessionLoading.current = true;
    try {
      let next = await getAccountSession();
      // A verified Better Auth session whose account is not completed yet (e.g. a
      // crash between sign-in and the bridge): complete it once, then re-read.
      if (next.kind === "needs_completion") {
        const done = await completeAccountSignup(locale);
        next = done.kind === "completed" ? await getAccountSession() : next;
      }
      setSession(next);
      if (next.kind === "signed_in") setChatRemaining(next.summary.chat.available);
    } finally {
      sessionLoading.current = false;
    }
  }, [locale]);

  const conversation = useMemo(
    () => ({
      turns,
      setTurns,
      text,
      setText,
      draftSaved,
      setDraftSaved,
      session,
      setSession,
      refreshSession,
      chatRemaining,
      setChatRemaining,
      conversationId,
      setConversationId,
    }),
    [turns, text, draftSaved, session, refreshSession, chatRemaining, conversationId],
  );
  const bridgeRef = useRef<TourBridgeHost | null>(null);
  const tourFocusRef = useRef<(() => void) | null>(null);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => setMounted(true), []);

  useEffect(() => {
    if (drawer !== "closed" && session === null) void refreshSession();
  }, [drawer, session, refreshSession]);

  const applyPause = useCallback((host: TourBridgeHost | null, state: DrawerState, focused: boolean) => {
    if (!host) return;
    void host.setPause("host", state !== "closed");
    void host.setPause("chat-input", state !== "closed" && focused);
  }, []);

  useEffect(() => {
    applyPause(bridgeRef.current, drawer, chatFocused);
  }, [drawer, chatFocused, applyPause]);

  const registerBridge = useCallback(
    (host: TourBridgeHost | null) => {
      bridgeRef.current = host;
      // A fresh mount starts with no reasons; replay the current ones (§3.6).
      applyPause(host, drawer, chatFocused);
    },
    [applyPause, drawer, chatFocused],
  );

  const openDrawer = useCallback((opts?: { chip?: string }) => {
    if (typeof document !== "undefined" && document.activeElement instanceof HTMLElement) {
      openerRef.current = document.activeElement;
    }
    if (opts?.chip) setPendingChip(opts.chip);
    setDrawer((d) => (d === "closed" ? "half" : d));
  }, []);

  const closeDrawer = useCallback((opts?: { restoreFocus?: boolean }) => {
    setDrawer("closed");
    setChatFocused(false);
    if (opts?.restoreFocus !== false) {
      const opener = openerRef.current;
      openerRef.current = null;
      if (opener && opener.isConnected) requestAnimationFrame(() => opener.focus({ preventScroll: true }));
    }
  }, []);

  const returnToTour = useCallback(() => {
    setDrawer("closed");
    setChatFocused(false);
    openerRef.current = null;
    const host = bridgeRef.current;
    if (host) {
      void host.setPause("host", false);
      void host.setPause("chat-input", false);
    }
    requestAnimationFrame(() => tourFocusRef.current?.());
  }, []);

  useEffect(() => onListingEvent("mirasa:open-mira", (d) => openDrawer({ chip: d.chip })), [openDrawer]);

  // Back from sign-in with a saved draft: reopen Mira so the visitor can press Send.
  useEffect(() => {
    try {
      if (window.sessionStorage.getItem(RESUME_KEY(slug)) === "1") {
        window.sessionStorage.removeItem(RESUME_KEY(slug));
        setDrawer("half");
      }
    } catch {
      /* private mode */
    }
  }, [slug]);

  const value = useMemo<MiraContextValue>(
    () => ({
      drawer,
      openDrawer,
      closeDrawer,
      setDrawer,
      tourActive,
      setTourActive,
      registerBridge,
      registerTourFocus: (fn) => {
        tourFocusRef.current = fn;
      },
      setTourSlot,
      setChatFocus: setChatFocused,
      returnToTour,
      pendingChip,
      consumePendingChip: () => setPendingChip(null),
      boxVisible,
      setBoxVisible,
    }),
    [drawer, openDrawer, closeDrawer, tourActive, registerBridge, returnToTour, pendingChip, boxVisible],
  );

  const inTour = tourActive && tourSlot;
  const portalTarget = mounted ? (inTour ? tourSlot : document.body) : null;

  return (
    <MiraCtx.Provider value={value}>
      <MiraConversationCtx.Provider value={{ props: chatProps, conversation }}>{children}</MiraConversationCtx.Provider>
      {portalTarget ? createPortal(
            <MiraDrawer {...chatProps} placement={inTour ? "tour" : "page"} conversation={conversation} />,
            portalTarget,
          ) : null}
    </MiraCtx.Provider>
  );
}
