"use client";

/**
 * Mira intake assistant (§5.4 "The forms are the source of truth; Mira guides").
 *
 * Calls C3's `POST /api/intake/mira/turn` and never blocks the direct cards: when
 * the skill is missing, switched off, out of budget or offline, the panel answers
 * with the locked checklist guidance and the step chips stay usable (they are free
 * and deterministic). `request_form_card` / `intake.card` effects focus the card.
 *
 * Privacy: the request body carries the draft id, locale and the typed message only.
 * The exact unit is masked out of the message before it leaves the browser.
 */
import { useEffect, useRef, useState } from "react";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import type { MediaKind } from "@/lib/uploads/constants";
import { INTAKE_CARDS, newUuid, sendIntakeMiraTurn, type CaptureTopic, type IntakeCardId, type StepState } from "./intake-client";
import type { IntakeUiCopy } from "./copy-slices";
import { stepTitle } from "./ReviewSubmitCard";
import { CheckIcon, Spinner } from "./ui";

type Bubble =
  | { id: string; role: "user"; text: string }
  | { id: string; role: "mira"; text: string; tone?: "note" | "warn"; retry?: { text: string; clientTurnId: string } }
  | { id: string; role: "guide"; title: string; body: string };

let bubbleSeq = 0;
const nextId = () => `b${++bubbleSeq}`;

const TOPIC_KIND: Record<CaptureTopic, MediaKind> = { walkthrough: "video", photos: "photo", plan: "document" };

export function IntakeMiraPanel({
  draftId,
  locale,
  copy,
  steps,
  unitRef,
  chatRemaining,
  onChatRemaining,
  onRequestCard,
  onGuide,
}: {
  draftId: string;
  locale: Locale;
  copy: IntakeUiCopy;
  steps: readonly StepState[];
  /** The unit as typed in the location card, read only to mask it. */
  unitRef: { readonly current: string };
  chatRemaining: number | null;
  onChatRemaining: (n: number) => void;
  onRequestCard: (card: IntakeCardId) => void;
  onGuide: (kind: MediaKind) => void;
}) {
  const M = copy.mira;
  const G = copy.intake.media_card;
  const [bubbles, setBubbles] = useState<Bubble[]>(() => [{ id: nextId(), role: "mira", text: copy.intake.checklist.intro_body }]);
  const [text, setText] = useState("");
  const [busy, setBusy] = useState(false);
  const [exhausted, setExhausted] = useState(false);
  const [conversationId, setConversationId] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const el = listRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [bubbles]);

  const guides: Record<CaptureTopic, { title: string; body: string }> = {
    walkthrough: { title: G.walkthrough_guide_title, body: G.walkthrough_guide_body },
    photos: { title: G.photos_guide_title, body: G.photos_guide_body },
    plan: { title: G.plan_guide_title, body: G.plan_guide_body },
  };

  const ask = async (value: string, retry?: { clientTurnId: string; bubbleId: string }) => {
    const message = value.trim();
    if (!message || busy) return;
    const clientTurnId = retry?.clientTurnId ?? newUuid();
    setBusy(true);
    if (retry) setBubbles((bs) => bs.filter((b) => b.id !== retry.bubbleId));
    else setBubbles((bs) => [...bs, { id: nextId(), role: "user", text: message }]);
    setText("");

    const result = await sendIntakeMiraTurn({
      draftId,
      locale,
      text: message,
      clientTurnId,
      conversationId,
      unit: unitRef.current,
    });
    setBusy(false);

    const add = (b: Bubble) => setBubbles((bs) => [...bs, b]);
    switch (result.kind) {
      case "answered": {
        if (result.conversationId) setConversationId(result.conversationId);
        if (result.messagesRemaining !== null) onChatRemaining(result.messagesRemaining);
        if (result.resting) add({ id: nextId(), role: "mira", tone: "note", text: `${M.resting_title}\n${copy.intake.checklist.intro_body}` });
        else if (result.text) add({ id: nextId(), role: "mira", text: result.text });
        else if (result.fallback) add({ id: nextId(), role: "mira", tone: "note", text: copy.intake.checklist.intro_body });
        for (const topic of result.guides) {
          add({ id: nextId(), role: "guide", ...guides[topic] });
          onGuide(TOPIC_KIND[topic]);
        }
        const card = result.confirmSubmit ? "review" : result.cards[0];
        if (card) onRequestCard(card);
        break;
      }
      case "quota_exhausted":
        setExhausted(true);
        onChatRemaining(0);
        add({ id: nextId(), role: "mira", tone: "note", text: `${M.limit_reached_title}\n${copy.intake.checklist.intro_body}` });
        break;
      case "unavailable":
        add({ id: nextId(), role: "mira", tone: "note", text: copy.intake.checklist.intro_body });
        break;
      case "rate_limited":
        add({ id: nextId(), role: "mira", tone: "warn", text: copy.common.rate_limited, retry: { text: message, clientTurnId } });
        break;
      case "network":
        add({ id: nextId(), role: "mira", tone: "warn", text: copy.common.network_error, retry: { text: message, clientTurnId } });
        break;
      case "unauthenticated":
      case "error":
      default:
        add({ id: nextId(), role: "mira", tone: "note", text: `${copy.common.unknown_error}\n${copy.intake.checklist.intro_body}` });
        break;
    }
  };

  const blocked = exhausted || chatRemaining === 0;

  return (
    <section aria-labelledby="intake-mira-title" className="flex min-h-[28rem] flex-col overflow-hidden rounded-xl border border-line bg-paper lg:max-h-[calc(100dvh-7rem)]" data-testid="intake-mira">
      <header className="flex items-start gap-3 border-b border-line px-5 py-4">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src="/brand/icon.svg" alt="" width={36} height={36} className="size-9 shrink-0" />
        <div className="min-w-0 flex-1">
          <h2 id="intake-mira-title" className="text-[15px] font-semibold text-ink">{M.drawer_title}</h2>
          <p className="text-xs leading-relaxed text-ink-3">{M.drawer_subtitle}</p>
          {chatRemaining !== null ? (
            <p className="mt-1 text-[13px] font-semibold text-ink-2 tabular-nums" data-testid="intake-mira-remaining">{interpolate(M.remaining_badge, { count: chatRemaining })}</p>
          ) : null}
        </div>
      </header>

      <nav aria-label={copy.intake.checklist.intro_title} className="border-b border-line px-4 py-3">
        <ul className="flex flex-wrap gap-1.5">
          {INTAKE_CARDS.map((id) => {
            const done = steps.find((s) => s.id === id)?.done ?? false;
            return (
              <li key={id}>
                <button
                  type="button"
                  onClick={() => onRequestCard(id)}
                  className={`inline-flex items-center min-h-11 gap-1 rounded-full border px-3 py-1 text-[13px] font-semibold transition focus-visible:outline-2 focus-visible:outline-accent ${
                    done ? "border-ok/30 bg-ok/10 text-ok" : "border-line bg-paper text-ink-2 hover:border-ink-3"
                  }`}
                  data-testid={`mira-chip-${id}`}
                >
                  {done ? <CheckIcon className="size-3" /> : null}
                  {stepTitle(copy, id)}
                </button>
              </li>
            );
          })}
        </ul>
      </nav>

      <div ref={listRef} className="flex-1 space-y-3 overflow-y-auto px-4 py-4" aria-live="polite" data-testid="intake-mira-log">
        {bubbles.map((b) =>
          b.role === "user" ? (
            <p key={b.id} className="ml-auto max-w-[85%] rounded-xl rounded-br-md bg-ink px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap text-paper">
              {b.text}
            </p>
          ) : b.role === "guide" ? (
            <div key={b.id} className="max-w-[92%] rounded-xl border border-accent/25 bg-accent/5 px-3.5 py-3">
              <p className="text-sm font-semibold text-accent">{b.title}</p>
              <p className="mt-1 text-sm leading-relaxed text-ink-2">{b.body}</p>
            </div>
          ) : (
            <div key={b.id} className="max-w-[92%]">
              <p
                className={`rounded-xl rounded-bl-md px-3.5 py-2.5 text-sm leading-relaxed whitespace-pre-wrap ${
                  b.tone === "warn" ? "bg-warn/10 text-warn" : b.tone === "note" ? "bg-paper-2/70 text-ink-2" : "bg-paper-2 text-ink"
                }`}
              >
                {b.text}
              </p>
              {b.retry ? (
                <button
                  type="button"
                  onClick={() => b.retry && void ask(b.retry.text, { clientTurnId: b.retry.clientTurnId, bubbleId: b.id })}
                  className="btn btn-secondary mt-1.5"
                >
                  {copy.common.retry}
                </button>
              ) : null}
            </div>
          ),
        )}
        {busy ? (
          <p className="inline-flex items-center gap-2 text-xs text-ink-3" role="status">
            <Spinner className="size-3.5" />
            {M.status_checking}
          </p>
        ) : null}
      </div>

      <form
        className="flex items-end gap-2 border-t border-line p-3"
        onSubmit={(e) => {
          e.preventDefault();
          void ask(text);
        }}
      >
        <label htmlFor="intake-mira-input" className="sr-only">
          {M.input_placeholder}
        </label>
        <textarea
          id="intake-mira-input"
          rows={2}
          value={text}
          maxLength={1000}
          disabled={blocked}
          placeholder={M.input_placeholder}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void ask(text);
            }
          }}
          className="field min-w-0 flex-1"
          data-testid="intake-mira-input"
        />
        <button
          type="submit"
          disabled={busy || blocked || !text.trim()}
          className="btn btn-primary shrink-0"
          data-testid="intake-mira-send"
        >
          {M.send_cta}
        </button>
      </form>
    </section>
  );
}
