"use client";

/**
 * One `/api/account/summary` read per page load, shared by the header menu, the owner
 * bar and the landing banner. It runs after mount only, so account state never appears
 * in server-rendered (cacheable, shareable) HTML.
 */
import { useEffect, useState } from "react";
import { questionsToAnswer } from "@/lib/account/listing-state";
import { getAccountSession, type AccountSession, type AccountSummary } from "@/lib/listings/client-api";

let pending: Promise<AccountSession> | null = null;

export function useAccountSession(): AccountSession | null {
  const [session, setSession] = useState<AccountSession | null>(null);
  useEffect(() => {
    let live = true;
    pending ??= getAccountSession();
    void pending.then((s) => {
      if (live) setSession(s);
    });
    return () => {
      live = false;
    };
  }, []);
  return session;
}

export function isSignedIn(session: AccountSession | null): boolean {
  return session?.kind === "signed_in" || session?.kind === "needs_completion" || session?.kind === "suspended";
}

export function pendingQuestions(summary: AccountSummary): number {
  return summary.owned_listings.reduce((sum, l) => sum + questionsToAnswer(l), 0);
}

/** Ends the session, then loads the home page so no account data stays in memory. */
export async function signOut(homeHref: string): Promise<void> {
  try {
    await fetch("/api/auth/sign-out", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      credentials: "same-origin",
      cache: "no-store",
    });
  } finally {
    window.location.replace(homeHref);
  }
}
