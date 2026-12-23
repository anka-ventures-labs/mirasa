/** What a listing's state means for the people who manage it. Pure; shared with the browser. */
import type { ManageCopy } from "./manage-copy";

export const LIFECYCLES = ["draft", "active", "under_offer", "paused", "expired", "rented", "sold", "archived"] as const;
export type Lifecycle = (typeof LIFECYCLES)[number];
export const VISIBILITIES = ["public", "unlisted", "private"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** Runs out by date, whether or not anything has recorded it. */
export function hasExpired(listing: { lifecycle: Lifecycle; expires_at: string | null }, now = Date.now()): boolean {
  if (listing.lifecycle === "expired") return true;
  return ["active", "under_offer", "paused"].includes(listing.lifecycle) && listing.expires_at !== null && Date.parse(listing.expires_at) <= now;
}

export type StateBadge = { label: string; tone: "ok" | "warn" | "quiet" };

/** "Live" is only said of a page a visitor can open. */
export function stateBadge(listing: { lifecycle: Lifecycle; visibility: Visibility; expired: boolean; reachable: boolean }, copy: ManageCopy): StateBadge {
  if (listing.expired) return { label: copy.state.expired, tone: "warn" };
  if (listing.lifecycle === "active" && !(listing.reachable && listing.visibility === "public")) {
    return listing.visibility === "public"
      ? { label: copy.state.paused, tone: "warn" }
      : { label: copy.visibility[listing.visibility], tone: "quiet" };
  }
  const tone = listing.reachable ? "ok" : listing.lifecycle === "paused" ? "warn" : "quiet";
  return { label: copy.state[listing.lifecycle], tone };
}

export type ListingAction = "publish" | "resume" | "available" | "under_offer" | "pause" | "rented" | "sold" | "renew" | "archive" | "release_hold";

type Rights = {
  lifecycle: Lifecycle;
  transaction_type: "lease" | "sale";
  expired: boolean;
  owner_paused: boolean;
  is_lister: boolean;
  is_agent: boolean;
  is_owner: boolean;
};

/**
 * The changes worth offering, most useful first. PostgreSQL decides again on every request
 * (`listing__transition`); this only keeps buttons that must fail off the page.
 */
export function listingActions(l: Rights): ListingAction[] {
  const open = l.lifecycle === "active" || l.lifecycle === "under_offer";
  const held = l.owner_paused && !l.is_owner;
  const actions: ListingAction[] = [];
  if (l.is_lister) {
    if (l.lifecycle === "draft") actions.push("publish");
    if (l.expired && !(l.lifecycle === "expired" && held)) actions.push("renew");
    if (l.lifecycle === "under_offer" && !l.expired) actions.push("available");
    if (l.lifecycle === "active" && !l.expired) actions.push("under_offer");
  }
  if (l.lifecycle === "paused" && !l.expired && !held && (l.is_lister || l.is_agent)) actions.push("resume");
  if ((open && (l.is_lister || l.is_agent || l.is_owner)) ||
      (l.lifecycle === "paused" && l.is_owner && !l.is_lister && !l.owner_paused)) actions.push("pause");
  if (l.is_lister && open) actions.push(l.transaction_type === "lease" ? "rented" : "sold");
  if (l.is_lister && !l.expired && (open || l.lifecycle === "paused")) actions.push("renew");
  if (l.owner_paused && l.is_owner && !l.is_lister) actions.push("release_hold");
  if ((l.is_lister || l.is_owner) && l.lifecycle !== "archived") actions.push("archive");
  return actions;
}

/** Questions this person has to answer. A home owner also sees the count on an agent's offer. */
export const questionsToAnswer = (l: { can_answer: boolean; open_question_count: number }): number => (l.can_answer ? l.open_question_count : 0);
