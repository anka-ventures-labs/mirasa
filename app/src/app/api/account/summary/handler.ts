import { NextResponse } from "next/server";
import { resolveAppOrigin } from "@/lib/auth/better-auth";
import type { AccountSummaryResponse } from "@/lib/listings/client-api";
import {
  resolveAuthSessionFromHeaders,
  type AuthSessionResolver,
} from "@/app/api/account/_lib/session";
import {
  createPgAccountStore,
  RECENT_LEADS_LIMIT,
  type AccountStore,
} from "@/app/api/account/_lib/store";

/** Free signup allowance shown as the denominator ("{count}/10", locked copy). */
export const FREE_CHAT_ALLOWANCE = 10;

const NO_STORE = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow", Vary: "Cookie" } as const;

export interface AccountSummaryOptions {
  readonly resolveSession?: AuthSessionResolver;
  readonly store?: AccountStore;
  readonly origin?: string;
}

function json(body: AccountSummaryResponse, status = 200): NextResponse {
  return NextResponse.json(body, { status, headers: NO_STORE });
}

/**
 * `GET /api/account/summary` (B2). Signed out → `200 { authenticated: false }`
 * without touching the database. Signed in → live B1 balances, the
 * `COUNT(*)` referral summary, and the session account's own listings and recent
 * leads. Those two reads pass the verified session token, and PostgreSQL resolves the
 * account from it (migration 012).
 * Storage failures are `503`, never `500`.
 */
export async function handleAccountSummaryGet(
  request: Request,
  options: AccountSummaryOptions = {},
): Promise<NextResponse> {
  const session = await (options.resolveSession ?? resolveAuthSessionFromHeaders)(request.headers);
  if (!session) return json({ authenticated: false });

  try {
    const store: AccountStore = options.store ?? createPgAccountStore();
    const account = await store.findAccountByAuthUserId(session.userId);
    if (!account || account.status === "pending") {
      return json({ authenticated: true, completed: false, status: account ? "pending" : "missing" });
    }
    if (account.status === "suspended") {
      return json({ authenticated: true, completed: false, status: "suspended" });
    }

    const origin = (options.origin ?? resolveAppOrigin()).replace(/\/+$/, "");
    // Owner reads are best-effort: if they fail (e.g. migration 012 not applied yet)
    // the balances still load, which keeps the Mira drawer's session check working.
    const ownerReads = Promise.all([
      store.listOwnedListings(session.sessionToken),
      store.listRecentLeads(session.sessionToken, RECENT_LEADS_LIMIT),
    ]).then(
      ([listings, leads]) => ({ ok: true as const, listings, leads }),
      () => ({ ok: false as const, listings: [], leads: [] }),
    );
    const [balances, referral, owner] = await Promise.all([
      store.getBalances(account.id),
      store.getReferralSummary(account.id, origin),
      ownerReads,
    ]);
    const invitePath = referral.referralCode
      ? `/r/${encodeURIComponent(referral.referralCode)}`
      : null;

    return json({
      authenticated: true,
      completed: true,
      status: "verified",
      grant_status: account.grantStatus ?? "granted",
      balances: {
        tour_credit: { ...balances.tour_credit },
        chat_message: { ...balances.chat_message },
      },
      chat: {
        available: balances.chat_message.available,
        allowance: FREE_CHAT_ALLOWANCE,
      },
      referral: {
        code: referral.referralCode,
        invite_path: invitePath,
        invite_url: invitePath ? `${origin}${invitePath}` : null,
        referred_count: referral.referredCount,
        rewarded_count: referral.rewardedCount,
        in_review_count: referral.inReviewCount,
        tour_credits_earned: referral.tourCreditsEarned,
      },
      owner_dashboard: owner.ok ? "ready" : "unavailable",
      owned_listings: owner.listings,
      recent_leads: owner.leads,
    });
  } catch {
    return json({ authenticated: true, completed: false, status: "unavailable" }, 503);
  }
}
