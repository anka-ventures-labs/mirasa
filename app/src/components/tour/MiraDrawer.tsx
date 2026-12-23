"use client";

/**
 * Mira drawer (§4.5, §4.8).
 *
 * - Tier 0 for everyone: chips and fully matched questions go to `POST /api/mira/quick`
 *   (zero model tokens) with a deterministic local fallback.
 * - Signed out: free text that Tier 0 cannot answer prompts sign-in and keeps the
 *   draft in `sessionStorage` for explicit resubmission after sign-in.
 * - Signed in (B2/B3): free text goes to `POST /api/mira/turn` with a per-message
 *   `client_turn_id`; the drawer shows the remaining-message badge, renders the
 *   verified answer, its cards and tour effects, and the locked limit notice when no
 *   messages are left (Tier 0, ask-the-owner and contact keep working).
 * Unknown facts end in an honest "not listed — ask the owner" escalation.
 *
 * Opening the drawer over a running tour sends `cmd.pause {reason:"host"}`; focusing
 * the input adds `chat-input`; collapsing clears both (via MiraContext).
 */
import { useCallback, useEffect, useId, useRef, useState, type Dispatch, type FormEvent, type KeyboardEvent, type SetStateAction } from "react";
import {
  isCompleteQuickAnswer,
  newClientTurnId,
  quickResultCoversChip,
  requestQuickAnswer,
  sendMiraTurn,
  type AccountSession,
  type QuickEffect,
} from "@/lib/listings/client-api";
import { emitListingEvent } from "@/lib/listings/events";
import type { QuickAnswer, QuickChip } from "@/lib/listings/quick";
import type { CommonCopy, HudCopy, ListingCopy, MiraCopy } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import { useMira } from "./MiraContext";

export type MiraDrawerProps = {
  slug: string;
  locale: Locale;
  placement: "page" | "tour";
  copy: {
    mira: MiraCopy;
    hud: HudCopy;
    common: Pick<CommonCopy, "close" | "unknown_error"> &
      Partial<Pick<CommonCopy, "rate_limited" | "network_error" | "retry">>;
    quick: Pick<ListingCopy["quick_answers"], "section_title">;
    askOwnerChip: string;
    contactChip: string;
  };
  chips: QuickChip[];
  views: Array<{ id: string; label: string }>;
  photos: Array<{ id: string; label: string }>;
  signInUrl: string;
};

/** Conversation state is owned by MiraRoot so moving the drawer between the page and
 * the tour wrapper (a portal remount) never resets it. */
export type MiraConversation = {
  turns: Turn[];
  setTurns: Dispatch<SetStateAction<Turn[]>>;
  text: string;
  setText: Dispatch<SetStateAction<string>>;
  draftSaved: boolean;
  setDraftSaved: Dispatch<SetStateAction<boolean>>;
  /** `null` until checked (lazily, on first open). */
  session: AccountSession | null;
  setSession: Dispatch<SetStateAction<AccountSession | null>>;
  refreshSession: () => Promise<void>;
  /** LC2 messages left for the signed-in account. */
  chatRemaining: number | null;
  setChatRemaining: Dispatch<SetStateAction<number | null>>;
  conversationId: string | null;
  setConversationId: Dispatch<SetStateAction<string | null>>;
};

export type Turn = {
  id: string;
  question: string;
  status: "pending" | "done";
  answers: QuickAnswer[];
  effects: QuickEffect[];
  signIn: boolean;
  /** LC2: the verified assistant text. */
  assistantText?: string;
  /** LC2: locked notices (`limit` = no messages left, `resting` = daily budget). */
  notice?: "limit" | "resting" | null;
  /** LC2 transport/refusal message (locked copy). */
  error?: string | null;
  /** LC2: retry the same message with the same idempotency key. */
  retry?: { clientTurnId: string; text: string } | null;
  /** LC2: ask-the-owner / contact offers carried by the turn's effects. */
  askOwner?: { fieldKey: string | null; label: string } | null;
  contact?: boolean;
};

const DRAFT_KEY = (slug: string) => `mirasa:mira-draft:${slug}`;
/** Set when the visitor leaves for sign-in; MiraRoot reopens the drawer on return. */
export const RESUME_KEY = (slug: string) => `mirasa:mira-resume:${slug}`;

function storageGet(key: string): string | null {
  try {
    return window.sessionStorage.getItem(key);
  } catch {
    return null;
  }
}
function storageSet(key: string, value: string | null) {
  try {
    if (value === null) window.sessionStorage.removeItem(key);
    else window.sessionStorage.setItem(key, value);
  } catch {
    /* private mode */
  }
}

let turnSeq = 0;

export function MiraDrawer({
  slug,
  locale,
  placement,
  copy,
  chips,
  views,
  photos,
  signInUrl,
  conversation,
}: MiraDrawerProps & { conversation: MiraConversation }) {
  const mira = useMira();
  const { drawer, setDrawer, closeDrawer, openDrawer, tourActive, pendingChip, consumePendingChip, setChatFocus, returnToTour } = mira;
  const {
    turns,
    setTurns,
    text,
    setText,
    draftSaved,
    setDraftSaved,
    session,
    setSession,
    chatRemaining,
    setChatRemaining,
    conversationId,
    setConversationId,
  } = conversation;
  const signedIn = session?.kind === "signed_in";
  const outOfMessages = signedIn && chatRemaining !== null && chatRemaining <= 0;
  const canChat = signedIn && !outOfMessages;
  const panelRef = useRef<HTMLDivElement>(null);
  const logRef = useRef<HTMLDivElement>(null);
  const [kbInset, setKbInset] = useState(0);
  const titleId = useId();
  const open = drawer !== "closed";
  const M = copy.mira;

  // Restore a draft retained for explicit resubmission after sign-in (§4.8).
  useEffect(() => {
    const draft = storageGet(DRAFT_KEY(slug));
    if (draft) setText((t) => t || draft);
  }, [slug, setText]);

  const viewLabel = useCallback((id: string) => views.find((v) => v.id === id)?.label ?? null, [views]);
  const photoLabel = useCallback((id: string) => photos.find((p) => p.id === id)?.label ?? null, [photos]);

  const ask = useCallback(
    async (input: { chip?: QuickChip; text?: string; notice?: Turn["notice"] }) => {
      const id = `t${++turnSeq}`;
      const question = input.chip ? input.chip.label : input.text ?? "";
      // Out of LC2 messages (signed in): Tier 0 still answers, never a sign-in prompt.
      const offerSignIn = !signedIn;
      setTurns((ts) => [
        ...ts,
        { id, question, status: "pending", answers: [], effects: [], signIn: false, notice: input.notice ?? null },
      ]);
      const result = await requestQuickAnswer({ slug, locale, text: question }, M.responses);
      let patch: Partial<Turn>;
      let saveDraft = false;
      if (input.chip) {
        // Precomputed chip cards come from the same public dossier; the live answer
        // wins only when it covers every field the chip answers.
        patch =
          result.kind === "answered" && quickResultCoversChip(result, input.chip.answers)
            ? { answers: result.answers, effects: result.effects }
            : { answers: input.chip.answers };
      } else if (result.kind === "answered") {
        const unresolved = result.answers.some((a) => a.state === "fallback");
        patch = { answers: result.answers, effects: result.effects, signIn: unresolved && offerSignIn };
        saveDraft = unresolved && offerSignIn;
      } else {
        // Free text with no Tier-0 match available: honest fallback + sign-in + owner.
        patch = {
          answers: [
            { fieldKey: null, state: "fallback", text: M.responses.fallback_honest, askOwner: { fieldKey: null, label: "" } },
          ],
          signIn: offerSignIn,
        };
        saveDraft = offerSignIn;
      }
      setTurns((ts) => ts.map((t) => (t.id === id ? { ...t, status: "done", ...patch } : t)));
      if (saveDraft) {
        storageSet(DRAFT_KEY(slug), input.text ?? null);
        setDraftSaved(true);
      }
    },
    [slug, locale, M.responses, signedIn, setTurns, setDraftSaved],
  );

  /** Signed-in free text → B3 LC2 turn. `retry` reuses the same idempotency key. */
  const askMira = useCallback(
    async (value: string, retry?: { turnId: string; clientTurnId: string }) => {
      const id = retry?.turnId ?? `t${++turnSeq}`;
      const clientTurnId = retry?.clientTurnId ?? newClientTurnId();
      const pending: Turn = { id, question: value, status: "pending", answers: [], effects: [], signIn: false };
      setTurns((ts) => (retry ? ts.map((t) => (t.id === id ? pending : t)) : [...ts, pending]));
      storageSet(DRAFT_KEY(slug), null);
      setDraftSaved(false);

      // §4.8: a complete, unambiguous Tier-0 match is answered free (no message used).
      if (!retry) {
        const quick = await requestQuickAnswer({ slug, locale, text: value }, M.responses);
        if (quick.kind === "answered" && isCompleteQuickAnswer(quick)) {
          setTurns((ts) =>
            ts.map((t) => (t.id === id ? { ...t, status: "done", answers: quick.answers, effects: quick.effects } : t)),
          );
          return;
        }
      }

      const result = await sendMiraTurn({ slug, locale, text: value, clientTurnId, conversationId }, M.responses);
      const done = (patch: Partial<Turn>) =>
        setTurns((ts) => ts.map((t) => (t.id === id ? { ...t, status: "done", ...patch } : t)));

      switch (result.kind) {
        case "answered": {
          setConversationId(result.conversationId);
          if (result.messagesRemaining !== null) setChatRemaining(result.messagesRemaining);
          else if (result.charged && !result.replayed) setChatRemaining((n) => (n === null ? n : Math.max(0, n - 1)));
          done({
            assistantText: result.text,
            answers: result.cards,
            effects: result.effects,
            notice: result.resting ? "resting" : null,
            askOwner: result.askOwner ?? (result.fallback ? { fieldKey: null, label: "" } : null),
            contact: result.contact,
          });
          return;
        }
        case "quota_exhausted": {
          // The 11th message: polite limit notice, then the free Tier-0 lookup.
          setChatRemaining(0);
          setTurns((ts) => ts.filter((t) => t.id !== id));
          await ask({ text: value, notice: "limit" });
          return;
        }
        case "unauthenticated": {
          setSession({ kind: "signed_out" });
          setTurns((ts) => ts.filter((t) => t.id !== id));
          await ask({ text: value });
          return;
        }
        case "rate_limited":
          done({ error: copy.common.rate_limited ?? copy.common.unknown_error, retry: { clientTurnId, text: value } });
          return;
        case "network":
          done({ error: copy.common.network_error ?? copy.common.unknown_error, retry: { clientTurnId, text: value } });
          return;
        case "in_progress":
          done({ error: copy.common.unknown_error, retry: { clientTurnId, text: value } });
          return;
        default:
          done({ error: copy.common.unknown_error, retry: null });
      }
    },
    [slug, locale, conversationId, M.responses, copy.common, ask, setTurns, setDraftSaved, setConversationId, setChatRemaining, setSession],
  );

  // A chip tapped outside the drawer opens it and asks once.
  useEffect(() => {
    if (!open || !pendingChip) return;
    const chip = chips.find((c) => c.key === pendingChip);
    consumePendingChip();
    if (chip) void ask({ chip });
  }, [open, pendingChip, chips, consumePendingChip, ask]);

  // Move focus into the drawer when it opens (never into the input: that would raise
  // the mobile keyboard unasked), and keep the newest answer in view.
  useEffect(() => {
    if (open) panelRef.current?.focus({ preventScroll: true });
  }, [open, placement]);
  useEffect(() => {
    const log = logRef.current;
    if (log) log.scrollTop = log.scrollHeight;
  }, [turns]);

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

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value) return;
    setText("");
    if (canChat) void askMira(value.slice(0, 1000));
    else void ask({ text: value.slice(0, 500), notice: outOfMessages ? "limit" : null });
  };

  const isTour = placement === "tour";
  const collapse = isTour ? returnToTour : () => closeDrawer();
  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      collapse();
    }
  };

  const runEffect = (effect: QuickEffect) => {
    // Effects run once, only on this explicit tap (§4.6).
    if (effect.cmd === "jump" && effect.view_id) emitListingEvent("mirasa:tour-jump", { viewId: effect.view_id });
    if (effect.cmd === "open_photo" && effect.photo_id) {
      if (!tourActive) closeDrawer({ restoreFocus: false });
      emitListingEvent("mirasa:open-photo", { photoId: effect.photo_id });
    }
  };

  const askOwner = (a: QuickAnswer, question: string) => {
    emitListingEvent("mirasa:ask-owner", {
      fieldKey: a.askOwner?.fieldKey ?? null,
      label: a.askOwner?.label || null,
      text: a.askOwner?.fieldKey ? undefined : question,
    });
  };

  const toContact = () => {
    closeDrawer({ restoreFocus: false });
    if (tourActive) returnToTour();
    emitListingEvent("mirasa:open-lead", {});
  };

  // ------------------------------------------------------------------ launcher
  // The page launcher stays mounted (hidden while open) so focus can return to it.
  // Inside the running tour the framed HUD owns the launcher (one visible at a time).
  const launcher =
    placement === "page" ? (
      <button
        type="button"
        hidden={open}
        onClick={() => openDrawer()}
        data-testid="mira-launcher"
        className="fixed right-4 bottom-[max(1rem,env(safe-area-inset-bottom))] z-20 hidden h-12 items-center gap-2 rounded-full bg-ink px-5 text-[15px] font-semibold text-paper shadow-[0_8px_24px_rgb(43_28_22/0.22)] transition hover:bg-accent lg:inline-flex focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
      >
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
            aria-label={M.drawer_title}
            aria-expanded={drawer === "full"}
            onClick={() => setDrawer(drawer === "full" ? "half" : "full")}
          >
            <span aria-hidden className="mx-auto block h-1 w-10 rounded-full bg-line" />
          </button>
        )}

        <header className="flex shrink-0 items-start gap-3 border-b border-line px-5 pt-2 pb-3 min-[900px]:pt-5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src="/brand/icon.svg" alt="" width={36} height={36} className="mt-0.5 size-9 shrink-0" />
          <div className="min-w-0 flex-1">
            <h2 id={titleId} className="text-[15px] leading-tight font-semibold">{M.drawer_title}</h2>
            <p className="mt-0.5 text-sm leading-snug text-ink-3">{M.drawer_subtitle}</p>
            {signedIn && chatRemaining !== null ? (
              <p
                className={`mt-1.5 inline-flex rounded-full px-2 py-0.5 text-xs font-semibold ${outOfMessages ? "bg-warn/10 text-warn" : "bg-accent/10 text-accent"}`}
                data-testid="mira-remaining"
              >
                {interpolate(M.quota.remaining_badge, { count: Math.max(0, chatRemaining) })}
              </p>
            ) : null}
          </div>
          <button
            type="button"
            onClick={collapse}
            className="-mr-1 grid size-11 shrink-0 place-items-center rounded-full text-ink-2 hover:bg-paper-2 focus-visible:outline-2 focus-visible:outline-accent"
            aria-label={copy.common.close}
            data-testid="mira-close"
          >
            <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </button>
        </header>

        <div ref={logRef} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-5 py-4" aria-live="polite">
          {tourActive ? (
            <button
              type="button"
              onClick={returnToTour}
              className="mb-4 inline-flex items-center gap-1.5 rounded-full border border-line min-h-11 px-3.5 py-1.5 text-sm font-semibold text-ink-2 hover:bg-paper-2 focus-visible:outline-2 focus-visible:outline-accent"
            >
              <svg aria-hidden viewBox="0 0 24 24" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="2"><path d="m15 5-7 7 7 7" /></svg>
              {copy.hud.return_to_tour}
            </button>
          ) : null}

          <section aria-label={copy.quick.section_title} className="rounded-xl bg-paper-2 p-3.5">
            <p className="text-[15px] font-semibold">{signedIn ? copy.quick.section_title : M.anon_banner.title}</p>
            <p className="mt-1 text-sm leading-relaxed text-ink-2">{M.quota.free_quick_note}</p>
            <div className="mt-3 flex flex-wrap gap-1.5">
              {chips.map((chip) => (
                <button
                  key={chip.key}
                  type="button"
                  onClick={() => void ask({ chip })}
                  className="min-h-11 rounded-[10px] border border-line-strong bg-paper px-3 py-1.5 text-left text-sm font-medium text-ink hover:border-ink focus-visible:outline-2 focus-visible:outline-accent"
                >
                  {chip.label}
                </button>
              ))}
            </div>
          </section>

          <ol className="mt-4 space-y-4">
            {turns.map((turn) => (
              <li key={turn.id} className="space-y-2">
                <p className="ml-auto w-fit max-w-[85%] rounded-xl rounded-br-sm bg-ink px-3.5 py-2 text-[15px] text-paper">{turn.question}</p>
                {turn.status === "pending" ? (
                  <p className="text-xs text-ink-3" role="status">{M.status_checking}</p>
                ) : (
                  <div className="space-y-2">
                    {turn.notice ? (
                      <Notice
                        title={turn.notice === "limit" ? M.quota.limit_reached_title : M.quota.resting_title}
                        body={turn.notice === "limit" ? M.quota.limit_reached_body : M.quota.resting_body}
                      />
                    ) : null}
                    {turn.assistantText ? (
                      <p className="max-w-[92%] rounded-xl rounded-bl-sm border border-line bg-paper px-3.5 py-2.5 text-[15px] leading-relaxed whitespace-pre-line text-ink" data-testid="mira-answer">
                        {turn.assistantText}
                      </p>
                    ) : null}
                    {turn.error ? (
                      <div className="max-w-[92%] rounded-xl rounded-bl-sm border border-warn/30 bg-warn/5 px-3.5 py-2.5 text-[15px] leading-relaxed text-ink" role="alert">
                        <p>{turn.error}</p>
                        {turn.retry ? (
                          <button
                            type="button"
                            onClick={() => turn.retry && void askMira(turn.retry.text, { turnId: turn.id, clientTurnId: turn.retry.clientTurnId })}
                            className="mt-2 rounded-full border border-line bg-paper min-h-11 px-3.5 py-1 text-sm font-semibold text-ink-2 hover:bg-paper-2 focus-visible:outline-2 focus-visible:outline-accent"
                          >
                            {copy.common.retry ?? M.send_cta}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {turn.answers.map((a, i) => (
                      <AnswerCard
                        key={i}
                        answer={a}
                        askOwnerLabel={copy.askOwnerChip}
                        contactLabel={copy.contactChip}
                        onAskOwner={() => askOwner(a, turn.question)}
                        onContact={toContact}
                      />
                    ))}
                    {turn.effects.length ? (
                      <div className="flex flex-wrap gap-1.5">
                        {turn.effects.map((e) => {
                          const label =
                            e.cmd === "jump" && e.view_id
                              ? viewLabel(e.view_id) && interpolate(copy.hud.jump_to_room_chip, { room: viewLabel(e.view_id) })
                              : e.photo_id && photoLabel(e.photo_id) && interpolate(copy.hud.open_photo_chip, { label: photoLabel(e.photo_id) });
                          if (!label) return null;
                          return (
                            <button
                              key={e.effect_id}
                              type="button"
                              onClick={() => runEffect(e)}
                              className="rounded-full bg-accent min-h-11 px-3.5 py-1.5 text-sm font-semibold text-paper hover:bg-accent/90 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                            >
                              {label}
                            </button>
                          );
                        })}
                      </div>
                    ) : null}
                    {turn.askOwner || turn.contact ? (
                      <div className="flex flex-wrap gap-1.5">
                        {turn.askOwner ? (
                          <button
                            type="button"
                            onClick={() =>
                              emitListingEvent("mirasa:ask-owner", {
                                fieldKey: turn.askOwner?.fieldKey ?? null,
                                label: null,
                                text: turn.askOwner?.fieldKey ? undefined : turn.question,
                              })
                            }
                            className="rounded-[10px] border border-accent min-h-11 px-3.5 py-1 text-sm font-semibold text-accent hover:bg-accent/5 focus-visible:outline-2 focus-visible:outline-accent"
                          >
                            {copy.askOwnerChip}
                          </button>
                        ) : null}
                        {turn.contact ? (
                          <button type="button" onClick={toContact} className="rounded-full border border-line min-h-11 px-3.5 py-1 text-sm font-semibold text-ink-2 hover:bg-paper-2 focus-visible:outline-2 focus-visible:outline-accent">
                            {copy.contactChip}
                          </button>
                        ) : null}
                      </div>
                    ) : null}
                    {turn.signIn ? (
                      <div className="rounded-xl border border-line p-3.5">
                        <p className="text-sm leading-relaxed text-ink-2">{M.anon_banner.body}</p>
                        <a
                          href={`${signInUrl}${signInUrl.includes("?") ? "&" : "?"}next=${encodeURIComponent(`/p/${slug}${locale === "en" ? "?lang=en" : ""}`)}${locale === "en" ? "&lang=en" : ""}`}
                          onClick={() => storageSet(RESUME_KEY(slug), "1")}
                          className="mt-2.5 inline-flex rounded-full bg-ink min-h-11 items-center px-3.5 py-1.5 text-sm font-semibold text-paper hover:bg-ink-2 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
                        >
                          {M.anon_banner.signin_cta}
                        </a>
                        {draftSaved ? <p className="mt-2 text-xs text-ink-3">{M.anon_banner.saved_draft_notice}</p> : null}
                      </div>
                    ) : null}
                  </div>
                )}
              </li>
            ))}
          </ol>
        </div>

        <form onSubmit={onSubmit} className="shrink-0 border-t border-line bg-paper px-4 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          {outOfMessages ? (
            <div className="mb-2.5" data-testid="mira-limit">
              <Notice title={M.quota.limit_reached_title} body={M.quota.limit_reached_body} />
            </div>
          ) : null}
          <div className="flex items-center gap-2">
            <input
              value={text}
              onChange={(e) => {
                setText(e.target.value);
                if (draftSaved) storageSet(DRAFT_KEY(slug), e.target.value || null);
              }}
              onFocus={() => setChatFocus(true)}
              onBlur={() => setChatFocus(false)}
              maxLength={canChat ? 1000 : 500}
              enterKeyHint="send"
              aria-label={canChat ? M.input_placeholder_signed_in : M.input_placeholder_anon}
              placeholder={canChat ? M.input_placeholder_signed_in : M.input_placeholder_anon}
              data-testid="mira-input"
              className="h-11 min-w-0 flex-1 rounded-[10px] border border-line-strong bg-paper px-3.5 text-base text-ink placeholder:text-ink-3 focus:border-accent focus:outline-none focus-visible:ring-2 focus-visible:ring-accent/30"
            />
            <button
              type="submit"
              className="h-11 shrink-0 rounded-[10px] bg-ink px-4 text-[15px] font-semibold text-paper hover:bg-accent/90 disabled:opacity-60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
              disabled={!text.trim()}
            >
              {M.send_cta}
            </button>
          </div>
          <p className="mt-2 text-xs leading-snug text-ink-3">{M.disclosure_note}</p>
        </form>
      </div>
    </>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div className="max-w-[92%] rounded-xl border border-line bg-paper-2 px-3.5 py-2.5" role="status">
      <p className="text-[15px] font-semibold text-ink">{title}</p>
      <p className="mt-1 text-sm leading-relaxed text-ink-2">{body}</p>
    </div>
  );
}

function AnswerCard({
  answer,
  askOwnerLabel,
  contactLabel,
  onAskOwner,
  onContact,
}: {
  answer: QuickAnswer;
  askOwnerLabel: string;
  contactLabel: string;
  onAskOwner: () => void;
  onContact: () => void;
}) {
  const tone =
    answer.state === "confirmed" || answer.state === "calc"
      ? "border-ok/25 bg-ok/5"
      : answer.state === "excluded"
        ? "border-warn/30 bg-warn/5"
        : "border-line bg-paper";
  return (
    <div className={`max-w-[92%] rounded-xl rounded-bl-sm border px-3.5 py-2.5 text-[15px] leading-relaxed ${tone}`} data-answer-state={answer.state}>
      {answer.prefix ? (
        <p className={`text-xs font-semibold ${answer.state === "excluded" ? "text-warn" : "text-ok"}`}>{answer.prefix}</p>
      ) : null}
      <p className="text-ink">{answer.text}</p>
      {answer.note ? <p className="mt-1 text-xs text-ink-2">{answer.note}</p> : null}
      {answer.askOwner || answer.contact ? (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {answer.askOwner ? (
            <button type="button" onClick={onAskOwner} className="rounded-[10px] border border-accent min-h-11 px-3.5 py-1 text-sm font-semibold text-accent hover:bg-accent/5 focus-visible:outline-2 focus-visible:outline-accent">
              {askOwnerLabel}
            </button>
          ) : null}
          {answer.contact ? (
            <button type="button" onClick={onContact} className="rounded-full border border-line min-h-11 px-3.5 py-1 text-sm font-semibold text-ink-2 hover:bg-paper-2 focus-visible:outline-2 focus-visible:outline-accent">
              {contactLabel}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
