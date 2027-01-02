import type { AtumIntent } from "@/lib/atum/store";

/** Why a step stopped. Each has its own text in `auth_account.atum.messages`. */
export type AtumMessage =
  | "account_already_linked"
  | "atum_already_linked"
  | "unlinked"
  | "expired"
  | "cancelled"
  | "signup_disabled"
  | "not_invited"
  | "recovery_invalid"
  | "rate_limited"
  | "unavailable";

/** What the browser does next. Types only, so client components can import it. */
export type AtumStep =
  | { readonly state: "choose"; readonly signup: boolean }
  | { readonly state: "sign_in" }
  | { readonly state: "connect" }
  | { readonly state: "pending" }
  /** Atum's access token ran out while the person was deciding: fetch a new one. */
  | { readonly state: "restart"; readonly intent: AtumIntent; readonly next: string }
  | { readonly state: "go"; readonly url: string }
  | { readonly state: "codes"; readonly codes: readonly string[] }
  | { readonly state: "saved" }
  | { readonly state: "message"; readonly code: AtumMessage };
