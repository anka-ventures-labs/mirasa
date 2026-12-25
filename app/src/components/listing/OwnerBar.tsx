"use client";

/**
 * Shown only to the lister of this home, after the browser has read its own session. The
 * server HTML is identical for everyone.
 */
import { useState } from "react";
import { useAccountSession } from "@/components/site/use-account-session";
import { questionsToAnswer } from "@/lib/account/listing-state";
import type { ListingCopy } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { localizedPath } from "@/lib/site/locale";

export function OwnerBar({ slug, locale, shareUrl, copied, copy }: { slug: string; locale: Locale; shareUrl: string; copied: string; copy: Pick<ListingCopy["price_panel"], "owner_bar_status" | "owner_bar_manage_cta" | "owner_bar_reply_cta" | "owner_bar_copy_link"> }) {
  const session = useAccountSession();
  const [done, setDone] = useState(false);
  const own = session?.kind === "signed_in" ? session.summary.owned_listings.find((l) => l.slug === slug) : undefined;
  if (!own) return null;
  return (
    <aside className="border-b border-line bg-lamp/45" data-testid="owner-bar">
      <div className="mx-auto flex max-w-[75rem] flex-wrap items-center gap-x-6 px-4 py-1 sm:px-6">
        <p className="mr-auto font-semibold">{copy.owner_bar_status}</p>
        <a href={localizedPath(`/account/listings/${own.short_id}`, locale)} className="text-link text-[15px]">
          {questionsToAnswer(own) ? `${copy.owner_bar_reply_cta} (${questionsToAnswer(own)})` : copy.owner_bar_manage_cta}
        </a>
        <button
          type="button"
          className="text-link text-[15px]"
          onClick={async () => {
            try {
              await navigator.clipboard.writeText(shareUrl);
              setDone(true);
              setTimeout(() => setDone(false), 2000);
            } catch {
              /* clipboard blocked */
            }
          }}
        >
          {done ? copied : copy.owner_bar_copy_link}
        </button>
      </div>
    </aside>
  );
}
