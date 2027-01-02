import type { Pool } from "pg";
import { requirePool } from "@/lib/db/pool";
import { getAccountBalances, type AccountBalances } from "@/lib/ledger";
import {
  completeAccountSignup,
  getReferralSummary,
  type CompleteAccountSignupInput,
  type CompleteAccountSignupResult,
  type ReferralSummary,
} from "@/lib/referrals";
import { recordConsentReceipt } from "@/lib/turn/store";
import type { Locale } from "@/lib/listings/schema";
import type { OwnedListingWire, RecentLeadWire } from "@/lib/listings/client-api";

export type AccountStatus = "pending" | "verified" | "suspended";

export interface AccountRow {
  readonly id: string;
  readonly status: AccountStatus;
  readonly grantStatus: "granted" | "duplicate_identity" | null;
}

export interface BootstrapPendingAccountInput {
  readonly authUserId: string;
  /** Null for an account without one (created with Atum). */
  readonly email: string | null;
  readonly displayName: string | null;
  readonly locale: Locale;
  /** First-touch snapshot; frozen by SQL on first insert only. */
  readonly refCode: string | null;
  readonly ipHash: Buffer | null;
  readonly deviceHash: Buffer | null;
}

export interface SignupConsentReceipt {
  readonly accountId: string;
  readonly purpose: "core" | "mira_chat";
  readonly changeId: string;
  readonly noticeVersion: string;
  readonly noticeDigest: string;
}

/**
 * Data port for the B2 account routes. Every write goes through a B1/A0 SQL
 * function or the A0 consent table; nothing here writes ledger or referral rows.
 */
export interface AccountStore {
  findAccountByAuthUserId(authUserId: string): Promise<AccountRow | null>;
  bootstrapPendingAccount(input: BootstrapPendingAccountInput): Promise<string>;
  /** `google` when the verified user has a Google provider row, else `email_otp`. */
  resolveVerifiedVia(authUserId: string): Promise<"google" | "email_otp">;
  /** The linked Atum identity behind a user that Atum created, or null. */
  findAtumSubject(authUserId: string): Promise<string | null>;
  completeSignup(input: CompleteAccountSignupInput): Promise<CompleteAccountSignupResult>;
  /** Idempotent on `changeId`; a repeat is a no-op (never revives a withdrawal). */
  recordSignupConsent(receipt: SignupConsentReceipt): Promise<void>;
  getBalances(accountId: string): Promise<AccountBalances>;
  getReferralSummary(accountId: string, origin: string): Promise<ReferralSummary>;
  /**
   * Migration 012 session-bound read: PostgreSQL resolves the account from the raw
   * session token (`AuthSession.sessionToken`) and rejects with SQLSTATE 28000 when
   * the session or account is not valid. No account id is accepted.
   */
  listOwnedListings(sessionToken: string): Promise<OwnedListingWire[]>;
  /** As above; newest leads across the session account's listings, no contact fields. */
  listRecentLeads(sessionToken: string, limit?: number): Promise<RecentLeadWire[]>;
}

/** Recent leads shown on `/account`; SQL also caps at 50. */
export const RECENT_LEADS_LIMIT = 20;

type Timestamp = Date | string;
const iso = (value: Timestamp): string => (value instanceof Date ? value.toISOString() : new Date(value).toISOString());
const isoOrNull = (value: Timestamp | null): string | null => (value === null ? null : iso(value));
/** `numeric`/`bigint` arrive as strings from node-postgres. */
const num = (value: string | number | null): number | null => (value === null ? null : Number(value));

interface OwnedListingRow {
  id: string;
  slug: string;
  title: string;
  status: OwnedListingWire["status"];
  plan_status: OwnedListingWire["plan_status"];
  unit_precision: OwnedListingWire["unit_precision"];
  property_type: OwnedListingWire["property_type"];
  list_price: string | number | null;
  list_price_currency: string;
  list_price_frequency: OwnedListingWire["list_price_frequency"];
  published_at: Timestamp | null;
  modification_timestamp: Timestamp;
  lead_count: string | number;
  open_question_count: string | number;
  short_id: string;
  lifecycle: OwnedListingWire["lifecycle"];
  visibility: OwnedListingWire["visibility"];
  expires_at: Timestamp | null;
  reachable: boolean;
  can_answer: boolean;
}

interface RecentLeadRow {
  id: string;
  listing_id: string;
  listing_slug: string;
  listing_title: string;
  name: string;
  intent: RecentLeadWire["intent"];
  created_at: Timestamp;
}

export interface PgAccountStorePools {
  /** `mirasa_app`: accounts read (six granted columns), session-bound dashboard, balances, referral summary, consent receipts. */
  readonly app?: Pool;
  /** `mirasa_auth`: bootstrap, `ba_account` read, signup completion. */
  readonly auth?: Pool;
}

function isUniqueViolation(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "23505"
  );
}

export function createPgAccountStore(pools: PgAccountStorePools = {}): AccountStore {
  const app = (): Pool => pools.app ?? requirePool("app");
  const auth = (): Pool => pools.auth ?? requirePool("auth");
  const appDb = () => (pools.app ? { db: pools.app } : {});
  const authDb = () => (pools.auth ? { db: pools.auth } : {});

  return {
    async findAccountByAuthUserId(authUserId) {
      const res = await app().query<{
        id: string;
        status: AccountStatus;
        grant_status: "granted" | "duplicate_identity" | null;
      }>(
        `SELECT id, status, grant_status FROM public.accounts WHERE auth_user_id = $1 LIMIT 1`,
        [authUserId],
      );
      const row = res.rows[0];
      return row ? { id: row.id, status: row.status, grantStatus: row.grant_status } : null;
    },

    async bootstrapPendingAccount(input) {
      const res = await auth().query<{ id: string }>(
        `SELECT public.auth_bootstrap_pending_account($1, $2, $3, $4, $5, $6, $7) AS id`,
        [
          input.authUserId,
          input.email,
          input.displayName,
          input.locale,
          input.refCode,
          input.ipHash,
          input.deviceHash,
        ],
      );
      const id = res.rows[0]?.id;
      if (!id) throw new Error("auth_bootstrap_pending_account returned no account.");
      return id;
    },

    async resolveVerifiedVia(authUserId) {
      const res = await auth().query<{ one: number }>(
        `SELECT 1 AS one FROM public.ba_account
          WHERE user_id = $1 AND provider_id = 'google' LIMIT 1`,
        [authUserId],
      );
      return res.rows.length > 0 ? "google" : "email_otp";
    },

    async findAtumSubject(authUserId) {
      const res = await auth().query<{ subject: string | null }>(
        `SELECT public.atum_id_signup_subject($1) AS subject`,
        [authUserId],
      );
      return res.rows[0]?.subject ?? null;
    },

    completeSignup(input) {
      return completeAccountSignup(input, authDb());
    },

    async recordSignupConsent(receipt) {
      try {
        await recordConsentReceipt(app(), {
          accountId: receipt.accountId,
          purpose: receipt.purpose,
          action: "grant",
          changeId: receipt.changeId,
          noticeVersion: receipt.noticeVersion,
          noticeDigest: receipt.noticeDigest,
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
      }
    },

    getBalances(accountId) {
      return getAccountBalances(accountId, appDb());
    },

    getReferralSummary(accountId, origin) {
      return getReferralSummary(accountId, origin, appDb());
    },

    async listOwnedListings(sessionToken) {
      const res = await app().query<OwnedListingRow>(
        `SELECT * FROM public.account_list_listings($1::text)`,
        [sessionToken],
      );
      return res.rows.map((r) => ({
        id: r.id,
        slug: r.slug,
        title: r.title,
        status: r.status,
        plan_status: r.plan_status,
        unit_precision: r.unit_precision,
        property_type: r.property_type,
        list_price: num(r.list_price),
        list_price_currency: r.list_price_currency.trim(),
        list_price_frequency: r.list_price_frequency,
        published_at: isoOrNull(r.published_at),
        modification_timestamp: iso(r.modification_timestamp),
        lead_count: num(r.lead_count) ?? 0,
        open_question_count: num(r.open_question_count) ?? 0,
        short_id: r.short_id,
        lifecycle: r.lifecycle,
        visibility: r.visibility,
        expires_at: isoOrNull(r.expires_at),
        reachable: r.reachable,
        can_answer: r.can_answer,
      }));
    },

    async listRecentLeads(sessionToken, limit = RECENT_LEADS_LIMIT) {
      const res = await app().query<RecentLeadRow>(
        `SELECT * FROM public.account_list_leads($1::text, $2::int)`,
        [sessionToken, limit],
      );
      return res.rows.map((r) => ({
        id: r.id,
        listing_id: r.listing_id,
        listing_slug: r.listing_slug,
        listing_title: r.listing_title,
        name: r.name,
        intent: r.intent,
        created_at: iso(r.created_at),
      }));
    },
  };
}
