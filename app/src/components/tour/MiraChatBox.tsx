"use client";

/** Mira as a chat window in the page itself: somebody who has never met Mira can see they may type. */
import { useEffect, useRef } from "react";
import { MiraAvatar, MiraComposer, MiraThread, useMiraChat } from "./MiraChat";
import { useMira, useMiraConversation } from "./MiraContext";

export function MiraChatBox({ className = "" }: { className?: string }) {
  const { props, conversation } = useMiraConversation();
  const { openDrawer, setBoxVisible } = useMira();
  const chat = useMiraChat(props, conversation);
  const ref = useRef<HTMLElement>(null);
  const C = props.copy.chat;

  // The floating button is only for when this box is off screen.
  useEffect(() => {
    const el = ref.current;
    if (!el || !("IntersectionObserver" in window)) return;
    const io = new IntersectionObserver(([entry]) => setBoxVisible(Boolean(entry?.isIntersecting)), { threshold: 0.35 });
    io.observe(el);
    return () => {
      io.disconnect();
      setBoxVisible(false);
    };
  }, [setBoxVisible]);

  return (
    <section ref={ref} id="mira" aria-labelledby="mira-box-title" className={`flex scroll-mt-24 flex-col overflow-hidden rounded-xl border border-line-strong bg-paper ${className}`} data-testid="mira-chat-box">
      <header className="flex shrink-0 items-center gap-3 bg-walnut px-4 py-3 text-paper">
        <MiraAvatar className="size-10" />
        <div className="min-w-0 flex-1">
          <h2 id="mira-box-title" className="text-[17px] leading-tight font-semibold">{C.mira_name}</h2>
          <p className="text-sm leading-snug text-paper/80">{C.mira_role}</p>
        </div>
        <button type="button" onClick={() => openDrawer()} aria-label={C.mira_expand} title={C.mira_expand} className="focus-ring -mr-1.5 grid size-11 shrink-0 cursor-pointer place-items-center rounded-full hover:bg-paper/10" data-testid="mira-expand">
          <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 4h6v6M20 4l-7 7M10 20H4v-6M4 20l7-7" /></svg>
        </button>
      </header>
      <MiraThread props={props} conversation={conversation} chat={chat} maxChips={3} className="flex-1 p-3.5" />
      <MiraComposer props={props} conversation={conversation} chat={chat} />
    </section>
  );
}
