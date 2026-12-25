"use client";

import { interpolate } from "@/lib/listings/interpolate";
import { pendingQuestions, useAccountSession } from "./use-account-session";

/** "N questions are waiting" for a signed-in lister; never present in server HTML. */
export function PendingBanner({ accountHref, copy }: { accountHref: string; copy: { body: string; cta: string } }) {
  const session = useAccountSession();
  const count = session?.kind === "signed_in" ? pendingQuestions(session.summary) : 0;
  if (!count) return null;
  return (
    <aside className="border-b border-line bg-lamp/45" data-testid="pending-banner">
      <div className="mx-auto flex max-w-[75rem] flex-wrap items-center gap-x-5 px-4 py-1 sm:px-6">
        <p className="font-semibold">{interpolate(copy.body, { count })}</p>
        <a href={accountHref} className="text-link text-[15px]">{copy.cta}</a>
      </div>
    </aside>
  );
}
