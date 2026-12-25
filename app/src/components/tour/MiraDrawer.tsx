"use client";

/**
 * Mira drawer (§4.5, §4.8): the page's chat in a bigger panel, and the only chat over a
 * running tour. How a message is answered is in MiraChat.
 *
 * Opening the drawer over a running tour sends `cmd.pause {reason:"host"}`; focusing
 * the input adds `chat-input`; collapsing clears both (via MiraContext).
 */
import { useEffect, useId, useRef, useState, type KeyboardEvent } from "react";
import { interpolate } from "@/lib/listings/interpolate";
import { MiraAvatar, MiraComposer, MiraThread, useMiraChat, type MiraChatProps, type MiraConversation } from "./MiraChat";
import { useMira } from "./MiraContext";

export function MiraDrawer({ placement, conversation, ...props }: MiraChatProps & { placement: "page" | "tour"; conversation: MiraConversation }) {
  const { copy, chips } = props;
  const { drawer, setDrawer, closeDrawer, openDrawer, tourActive, pendingChip, consumePendingChip, returnToTour, boxVisible } = useMira();
  const chat = useMiraChat(props, conversation);
  const { ask, signedIn, outOfMessages } = chat;
  const { chatRemaining } = conversation;
  const panelRef = useRef<HTMLDivElement>(null);
  const [kbInset, setKbInset] = useState(0);
  const titleId = useId();
  const open = drawer !== "closed";
  const M = copy.mira;

  // A chip tapped outside the drawer opens it and asks once.
  useEffect(() => {
    if (!open || !pendingChip) return;
    const chip = chips.find((c) => c.key === pendingChip);
    consumePendingChip();
    if (chip) void ask({ chip });
  }, [open, pendingChip, chips, consumePendingChip, ask]);

  // Move focus into the drawer when it opens (never into the input: that would raise
  // the mobile keyboard unasked).
  useEffect(() => {
    if (open) panelRef.current?.focus({ preventScroll: true });
  }, [open, placement]);
  // Mobile keyboard: keep the sheet above the on-screen keyboard (visualViewport).
  useEffect(() => {
    if (!open || typeof window === "undefined" || !window.visualViewport) return;
    const vv = window.visualViewport;
    const update = () => setKbInset(Math.max(0, Math.round(window.innerHeight - vv.height - vv.offsetTop)));
    update();
    vv.addEventListener("resize", update);
    vv.addEventListener("scroll", update);
    return () => {
      vv.removeEventListener("resize", update);
      vv.removeEventListener("scroll", update);
    };
  }, [open]);

  const isTour = placement === "tour";
  const collapse = isTour ? returnToTour : () => closeDrawer();
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      collapse();
    }
  };

  // ------------------------------------------------------------------ launcher
  // The page launcher stays mounted (hidden while open) so focus can return to it.
  // Inside the running tour the framed HUD owns the launcher (one visible at a time).
  const launcher =
    placement === "page" ? (
      <button
        type="button"
        hidden={open || boxVisible}
        onClick={() => openDrawer()}
        data-testid="mira-launcher"
        className="fixed right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-20 hidden h-12 items-center gap-2 rounded-full bg-walnut px-5 text-[15px] font-semibold text-paper shadow-[0_8px_24px_rgb(43_28_22/0.22)] transition hover:bg-accent lg:[&:not([hidden])]:inline-flex focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
        <ChatIcon />
        {copy.hud.mira_button_label}
      </button>
    ) : null;
  if (!open) return launcher;

  // ------------------------------------------------------------------ open
  const sheetHeight = drawer === "full" ? "85dvh" : "45dvh";
  return (
    <>
      {launcher}
      {isTour ? (
        <button
          type="button"
          tabIndex={-1}
          aria-label={copy.common.close}
          onClick={collapse}
          className="absolute inset-0 bg-black/35 min-[900px]:hidden"
        />
      ) : null}
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="false"
        aria-labelledby={titleId}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        data-testid="mira-drawer"
        data-state={drawer}
        style={{ ["--sheet-h" as string]: sheetHeight, ["--kb" as string]: `${kbInset}px` }}
        className={[
          "z-40 flex flex-col overflow-hidden bg-paper text-ink outline-none",
          // The in-tour panel fills the stage slot. Page-only chat keeps its bottom sheet.
          isTour
            ? "relative mb-[var(--kb)] w-[min(380px,91%)] rounded-l-2xl border-l border-line shadow-2xl min-[900px]:mb-0 min-[900px]:w-full min-[900px]:rounded-none min-[900px]:shadow-none"
            : "fixed inset-x-0 bottom-[var(--kb)] h-[var(--sheet-h)] rounded-t-2xl border-t border-line shadow-[0_-12px_40px_-12px_rgb(0_0_0/0.35)] min-[900px]:inset-x-auto min-[900px]:top-0 min-[900px]:right-0 min-[900px]:bottom-0 min-[900px]:h-dvh min-[900px]:w-[380px] min-[900px]:rounded-none min-[900px]:border-t-0 min-[900px]:border-l",
        ].join(" ")}
      >
        {!isTour && (
          <button
            type="button"
            className="mx-auto h-6 w-24 shrink-0 rounded-full focus-visible:outline-2 focus-visible:outline-accent min-[900px]:hidden"
            aria-label={copy.chat.mira_expand}
            aria-expanded={drawer === "full"}
            onClick={() => setDrawer(drawer === "full" ? "half" : "full")}
          >
            <span aria-hidden className="mx-auto block h-1 w-10 rounded-full bg-line" />
          </button>
        )}

        <header className="flex shrink-0 items-center gap-3 border-b border-line px-4 pt-2 pb-3 min-[900px]:bg-walnut min-[900px]:py-3 min-[900px]:text-paper">
          <MiraAvatar className="size-10" />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[17px] leading-tight font-semibold">{copy.chat.mira_name}</h2>
            <p className="text-sm leading-snug opacity-80">{copy.chat.mira_role}</p>
          </div>
          {signedIn && chatRemaining !== null ? (
            <p className={`rounded-full bg-paper px-2.5 py-1 text-xs font-semibold ${outOfMessages ? "text-warn" : "text-accent"}`} data-testid="mira-remaining">
              {interpolate(M.quota.remaining_badge, { count: Math.max(0, chatRemaining) })}
            </p>
          ) : null}
          <button type="button" onClick={collapse} className="focus-ring -mr-1 grid size-11 shrink-0 cursor-pointer place-items-center rounded-full" aria-label={copy.common.close} data-testid="mira-close">
            <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </header>

        {tourActive ? (
          <button type="button" onClick={returnToTour} className="focus-ring mx-4 mt-3 inline-flex min-h-11 items-center gap-1.5 self-start rounded-full border border-line px-3.5 text-sm font-semibold text-ink-2 hover:bg-paper-2">
            <svg aria-hidden viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2"><path d="m15 5-7 7 7 7" /></svg>
            {copy.hud.return_to_tour}
          </button>
        ) : null}
        <MiraThread props={props} conversation={conversation} chat={chat} className="flex-1 px-4 py-4" />
        <MiraComposer props={props} conversation={conversation} chat={chat} />
      </div>
    </>
  );
}

export function ChatIcon({ className = "size-5" }: { className?: string }) {
  return (
    <svg aria-hidden viewBox="0 0 24 24" className={className} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M4 6.500a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-6.500L7 20.500v-4H6a2 2 0 0 1-2-2zM8.500 10.500h.01M12 10.500h.01M15.500 10.500h.01" />
    </svg>
  );
}
