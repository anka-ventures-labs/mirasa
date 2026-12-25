"use client";

/**
 * The conversation with Mira, shared by the chat box on the page and the drawer over the
 * tour: one hook for sending, one thread, one message field. State lives in MiraRoot, so an
 * answer given in one place is also there in the other.
 */
import { useCallback, useEffect, useRef, type Dispatch, type FormEvent, type SetStateAction } from "react";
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
import type { CommonCopy, CopyDictionary, HudCopy, MiraCopy } from "@/lib/listings/copy";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import { useMira } from "./MiraContext";

export type MiraChatProps = {
  slug: string;
  locale: Locale;
  copy: {
    mira: MiraCopy;
    hud: HudCopy;
    common: Pick<CommonCopy, "close" | "unknown_error"> &
      Partial<Pick<CommonCopy, "rate_limited" | "network_error" | "retry">>;
    chat: Pick<CopyDictionary["portal"], "mira_name" | "mira_role" | "mira_greeting" | "mira_suggest_label" | "mira_placeholder" | "mira_send" | "mira_expand">;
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
  /** LC2: retry the same message with the same idempotency key, which the conversation is part of. */
  retry?: { clientTurnId: string; text: string; conversationId: string | null } | null;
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

export function useMiraChat({ slug, locale, copy }: MiraChatProps, conversation: MiraConversation) {
  const { closeDrawer, tourActive, returnToTour } = useMira();
  const { turns, setTurns, text, setText, setDraftSaved, session, setSession, chatRemaining, setChatRemaining, conversationId, setConversationId } = conversation;
  const signedIn = session?.kind === "signed_in";
  const outOfMessages = signedIn && chatRemaining !== null && chatRemaining <= 0;
  const canChat = signedIn && !outOfMessages;
  // One question at a time, in the box and the drawer alike: the first answer names the conversation the next belongs to.
  const busy = turns.some((t) => t.status === "pending");
  const M = copy.mira;

  // Restore a draft retained for explicit resubmission after sign-in (§4.8).
  useEffect(() => {
    const draft = storageGet(DRAFT_KEY(slug));
    if (draft) setText((t) => t || draft);
  }, [slug, setText]);

  const ask = useCallback(
    async (input: { chip?: QuickChip; text?: string; notice?: Turn["notice"]; signedOut?: boolean }) => {
      const id = `t${++turnSeq}`;
      const question = input.chip ? input.chip.label : input.text ?? "";
      // Out of LC2 messages (signed in): Tier 0 still answers, never a sign-in prompt.
      const offerSignIn = !signedIn || input.signedOut === true;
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
    async (value: string, retry?: { turnId: string; clientTurnId: string; conversationId: string | null }) => {
      const id = retry?.turnId ?? `t${++turnSeq}`;
      const clientTurnId = retry?.clientTurnId ?? newClientTurnId();
      const inConversation = retry ? retry.conversationId : conversationId;
      const again = { clientTurnId, text: value, conversationId: inConversation };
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

      const result = await sendMiraTurn({ slug, locale, text: value, clientTurnId, conversationId: inConversation }, M.responses);
      const done = (patch: Partial<Turn>) =>
        setTurns((ts) => ts.map((t) => (t.id === id ? { ...t, status: "done", ...patch } : t)));

      switch (result.kind) {
        case "answered": {
          // A late retry must not pull newer questions back into an older conversation.
          setConversationId((now) => (retry && now ? now : result.conversationId));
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
          await ask({ text: value, signedOut: true });
          return;
        }
        case "rate_limited":
          done({ error: copy.common.rate_limited ?? copy.common.unknown_error, retry: again });
          return;
        case "network":
          done({ error: copy.common.network_error ?? copy.common.unknown_error, retry: again });
          return;
        case "in_progress":
          done({ error: copy.common.unknown_error, retry: again });
          return;
        default:
          done({ error: copy.common.unknown_error, retry: null });
      }
    },
    [slug, locale, conversationId, M.responses, copy.common, ask, setTurns, setDraftSaved, setConversationId, setChatRemaining, setSession],
  );

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    const value = text.trim();
    if (!value || busy) return;
    setText("");
    if (canChat) void askMira(value.slice(0, 1000));
    else void ask({ text: value.slice(0, 500), notice: outOfMessages ? "limit" : null });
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

  return { ask, askMira, onSubmit, runEffect, askOwner, toContact, signedIn, outOfMessages, canChat, busy };
}

export type MiraChat = ReturnType<typeof useMiraChat>;

export function MiraAvatar({ className = "size-7" }: { className?: string }) {
  return (
    <span aria-hidden className={`grid shrink-0 place-items-center overflow-hidden rounded-full bg-lamp text-walnut ${className}`}>
      <svg viewBox="0 0 24 24" className="size-[62%]" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12 3.5v2.500M6.500 8.500h11a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2h-11a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z" />
        <path d="M9.300 12.500v1.200M14.700 12.500v1.200" strokeWidth="2.400" />
      </svg>
    </span>
  );
}

/** Greeting, the exchange so far, and the suggested questions not asked yet. */
export function MiraThread({ props, conversation, chat, maxChips, className = "" }: { props: MiraChatProps; conversation: MiraConversation; chat: MiraChat; maxChips?: number; className?: string }) {
  const { slug, locale, copy, chips, views, photos, signInUrl } = props;
  const { turns, draftSaved } = conversation;
  const { ask, askMira, runEffect, askOwner, toContact, busy } = chat;
  const M = copy.mira;
  const logRef = useRef<HTMLDivElement>(null);
  const viewLabel = (id: string) => views.find((v) => v.id === id)?.label ?? null;
  const photoLabel = (id: string) => photos.find((p) => p.id === id)?.label ?? null;
  const asked = new Set(turns.map((t) => t.question));
  const open = chips.filter((c) => !asked.has(c.label)).slice(0, maxChips);

  // The newest question goes to the top with its answer under it, so a long answer reads from its first line.
  useEffect(() => {
    const log = logRef.current;
    const last = log?.querySelector<HTMLElement>("[data-turn]:last-child");
    if (log && last) log.scrollTop += last.getBoundingClientRect().top - log.getBoundingClientRect().top - 12;
  }, [turns]);

  return (
    <div ref={logRef} role="log" aria-live="polite" aria-label={copy.chat.mira_name} tabIndex={0} className={`focus-ring min-h-0 overflow-y-auto overscroll-contain -outline-offset-2 ${className}`}>
      <div className="flex items-end gap-2">
        <MiraAvatar />
        <p className="w-fit rounded-2xl rounded-bl-md bg-paper-3 px-3.5 py-2.5 text-[15px] leading-relaxed" data-testid="mira-greeting">{copy.chat.mira_greeting}</p>
      </div>
      {turns.length ? (
          <ol className="mt-4 space-y-4">
            {turns.map((turn) => (
              <li key={turn.id} data-turn className="space-y-2">
                <p className="ml-auto w-fit max-w-[85%] rounded-2xl rounded-br-md bg-walnut px-3.5 py-2 text-[15px] text-paper">{turn.question}</p>
                {turn.status === "pending" ? (
                  <div className="flex items-end gap-2" role="status">
                    <MiraAvatar />
                    <span className="flex h-10 items-center gap-1 rounded-2xl rounded-bl-md bg-paper-3 px-4">
                      <span className="sr-only">{M.status_checking}</span>
                      {[0, 1, 2].map((i) => <span key={i} aria-hidden style={{ animationDelay: `${i * 140}ms` }} className="size-1.5 animate-bounce rounded-full bg-ink-3" />)}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-end gap-2">
                    <MiraAvatar />
                    <div className="min-w-0 flex-1 space-y-2">
                    {turn.notice ? (
                      <Notice
                        title={turn.notice === "limit" ? M.quota.limit_reached_title : M.quota.resting_title}
                        body={turn.notice === "limit" ? M.quota.limit_reached_body : M.quota.resting_body}
                      />
                    ) : null}
                    {turn.assistantText ? (
                      <p className="w-fit rounded-2xl rounded-bl-md bg-paper-3 px-3.5 py-2.5 text-[15px] leading-relaxed whitespace-pre-line text-ink" data-testid="mira-answer">
                        {turn.assistantText}
                      </p>
                    ) : null}
                    {turn.error ? (
                      <div className="rounded-2xl rounded-bl-md border border-warn/30 bg-warn/5 px-3.5 py-2.5 text-[15px] leading-relaxed text-ink" role="alert">
                        <p>{turn.error}</p>
                        {turn.retry ? (
                          <button
                            type="button"
                            aria-disabled={busy}
                            onClick={() => !busy && turn.retry && void askMira(turn.retry.text, { turnId: turn.id, ...turn.retry })}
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
                  </div>
                )}
              </li>
            ))}
          </ol>
      ) : null}
      {open.length && !busy ? (
        <div className="mt-4 pl-9">
          <p className="text-[13px] text-ink-3">{copy.chat.mira_suggest_label}</p>
          <div className="mt-1.5 flex flex-wrap gap-1.5">
            {open.map((chip) => (
              <button
                key={chip.key}
                type="button"
                data-chip={chip.key}
                onClick={() => void ask({ chip })}
                className="focus-ring min-h-11 rounded-2xl border border-clay/55 bg-paper px-3.5 py-1.5 text-left text-[15px] leading-snug font-medium text-clay hover:bg-clay/5"
              >
                {chip.label}
              </button>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function MiraComposer({ props, conversation, chat }: { props: MiraChatProps; conversation: MiraConversation; chat: MiraChat }) {
  const { setChatFocus } = useMira();
  const { slug, copy } = props;
  const { text, setText, draftSaved, session, refreshSession } = conversation;
  const { canChat, outOfMessages, onSubmit, busy } = chat;
  const M = copy.mira;
  return (
    <form onSubmit={onSubmit} className="shrink-0 border-t border-line bg-paper px-3 pt-3 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
      {outOfMessages ? (
        <div className="mb-2.5" data-testid="mira-limit">
          <Notice title={M.quota.limit_reached_title} body={M.quota.limit_reached_body} />
        </div>
      ) : null}
      <div className="flex items-center gap-1 rounded-full border border-line-strong bg-paper pr-1 pl-4 focus-within:border-accent focus-within:ring-2 focus-within:ring-accent/30">
        <input
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            if (draftSaved) storageSet(DRAFT_KEY(slug), e.target.value || null);
          }}
          onFocus={() => {
            setChatFocus(true);
            // Asked only once somebody means to write, so a page view costs no request.
            if (session === null) void refreshSession();
          }}
          onBlur={() => setChatFocus(false)}
          maxLength={canChat ? 1000 : 500}
          enterKeyHint="send"
          autoComplete="off"
          aria-label={copy.chat.mira_placeholder}
          placeholder={copy.chat.mira_placeholder}
          data-testid="mira-input"
          className="h-12 min-w-0 flex-1 bg-transparent text-base text-ink placeholder:text-ink-3 focus:outline-none"
        />
        <button
          type="submit"
          aria-label={copy.chat.mira_send}
          aria-disabled={busy}
          data-testid="mira-send"
          className="focus-ring grid size-11 shrink-0 cursor-pointer place-items-center rounded-full"
        >
          <span className="grid size-9 place-items-center rounded-full bg-clay text-paper in-aria-disabled:opacity-45">
            <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 19V5M6 11l6-6 6 6" /></svg>
          </span>
        </button>
      </div>
      <p className="mt-2 px-1 text-xs leading-snug text-ink-3">{M.disclosure_note}</p>
    </form>
  );
}

function Notice({ title, body }: { title: string; body: string }) {
  return (
    <div className="rounded-xl border border-line bg-paper-2 px-3.5 py-2.5" role="status">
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
        : "border-line bg-paper-3";
  return (
    <div className={`w-fit rounded-2xl rounded-bl-md border px-3.5 py-2.5 text-[15px] leading-relaxed ${tone}`} data-answer-state={answer.state}>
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
