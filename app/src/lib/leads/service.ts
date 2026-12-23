import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveTrustedOrigins } from "@/lib/auth/better-auth";
import {
  normalizeDeliveryEmail,
  resolveIdentityPepper,
} from "@/lib/auth/email-canonical";
import {
  CONVERSATION_NOT_FOUND,
  hasSqlState,
  RESOURCE_NOT_FOUND,
  withAnonymousFallback,
  type VerifiedSession,
} from "@/lib/auth/session-rpc";
import { query } from "@/lib/db/pool";
import { getLocaleCopy } from "@/lib/mira/contracts";
import { scrubVisitorText } from "@/lib/mira/normalize";
import type { Locale } from "@/lib/mira/types";
import type { OutboxStore } from "@/lib/notify/types";
import {
  checkRateLimit,
  RATE_LIMIT_RULES,
  type RateLimitExecutor,
} from "@/lib/ratelimit";
import {
  computeHmacSha256Buffer,
  extractTrustedClientIp,
  sha256Hex,
  verifyMutationOrigin,
} from "@/lib/security/verify";
import { verifyTurnstileToken, type TurnstileVerifier } from "./turnstile";

export const LEAD_CONSENT_NOTICE_VERSION = "mirasa-lead-consent/1";

export const leadRequestSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, "Invalid listing slug"),
    intent: z.enum(["viewing", "question", "offer"]).optional(),
    name: z.string().trim().min(1).max(120),
    phone: z.string().trim().max(32).optional(),
    email: z.string().trim().max(254).optional(),
    zalo: z.string().trim().max(64).optional(),
    message: z.string().trim().max(1000).optional(),
    preferred_time: z.string().trim().max(120).optional(),
    source: z.enum(["page_form", "mira_card", "hud_cta"]).default("page_form"),
    context: z
      .object({
        view_id: z.string().trim().max(64).optional(),
        photo_id: z.string().trim().max(64).optional(),
        conversation_id: z.string().uuid().optional(),
      })
      .strict()
      .optional(),
    consent_accepted: z.literal(true),
    locale: z.enum(["vi", "en"]).default("vi"),
    visitor_id: z.string().uuid().optional(),
    turnstile_token: z.string().optional(),
  })
  .strict();

export type LeadRequestPayload = z.infer<typeof leadRequestSchema>;

/**
 * Normalize Vietnamese or international phone numbers into strict E.164 format.
 */
export function normalizePhoneToE164(raw: string | undefined): string | null {
  if (!raw) return null;
  const cleaned = raw.replace(/[\s().-]+/g, "");
  if (!cleaned) return null;

  let candidate: string;
  if (cleaned.startsWith("+")) {
    candidate = cleaned;
  } else if (cleaned.startsWith("00")) {
    candidate = `+${cleaned.slice(2)}`;
  } else if (cleaned.startsWith("0") && cleaned.length >= 9 && cleaned.length <= 11) {
    candidate = `+84${cleaned.slice(1)}`;
  } else if (cleaned.startsWith("84") && cleaned.length >= 10 && cleaned.length <= 12) {
    candidate = `+${cleaned}`;
  } else {
    return null;
  }

  return /^\+[1-9]\d{7,14}$/.test(candidate) ? candidate : null;
}

/**
 * Compute YYYY-MM-DD in Asia/Ho_Chi_Minh timezone to match PG `created_day` default (§3.4.9).
 */
export function getVietnamCalendarDay(now: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ho_Chi_Minh",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(now);
}

export function computeLeadContactHash(
  phoneE164: string | null,
  email: string | null,
  pepper = resolveIdentityPepper(),
): Buffer {
  const canonical = phoneE164 ? `phone:${phoneE164}` : `email:${email ?? ""}`;
  return computeHmacSha256Buffer(pepper, canonical);
}

export interface LeadRecord {
  id: string;
  listing_id: string;
  account_id: string | null;
  visitor_id: string | null;
  name: string;
  phone_e164: string | null;
  email: string | null;
  zalo: string | null;
  message: string | null;
  preferred_time: string | null;
  source: "page_form" | "mira_card" | "hud_cta";
  context: Record<string, unknown> | null;
  consent_notice_version: string;
  consent_notice_digest: string;
  consented_at: Date;
  contact_hash: Buffer;
  created_day: string;
  status: "new" | "notified" | "contacted" | "closed" | "spam";
  ip_hash: Buffer;
  created_at: Date;
}

export interface LeadListingTarget {
  id: string;
  slug: string;
  ownerAccountId: string;
  status: string;
}

export interface PersistLeadInput {
  listingSlug: string;
  /** Verified session token, or null for an anonymous visitor. Never log it. */
  sessionToken: string | null;
  /** Stored only when no account is resolved from the session. */
  visitorId: string;
  /** Checked against the session's account and this listing; ignored when anonymous. */
  conversationId: string | null;
  name: string;
  phoneE164: string | null;
  email: string | null;
  zalo: string | null;
  message: string | null;
  preferredTime: string | null;
  source: "page_form" | "mira_card" | "hud_cta";
  context: Record<string, unknown> | null;
  consentNoticeVersion: string;
  consentNoticeDigest: string;
  consentedAt: Date;
  contactHash: Buffer;
  createdDay: string;
  ipHash: Buffer;
  locale: Locale;
}

export type PersistLeadResult =
  | { found: false; missing: "listing" | "conversation" }
  | { found: true; created: boolean; leadId: string | null };

export interface LeadStore {
  createLeadAndEnqueueOwnerNotification(
    input: PersistLeadInput,
  ): Promise<PersistLeadResult>;
}

/**
 * PostgreSQL persistence through `lead_create` (migration 012), the only app-role
 * path into `leads`. The function resolves the account from the session token, locks
 * the published listing, stamps consent and the calendar day from the database clock
 * (so `input.consentedAt` and `input.createdDay` serve the in-memory store only), and
 * deduplicates by `(listing_id, contact_hash, created_day)`. The `lead_owner_notice`
 * trigger queues the owner email in the same transaction (§3.4.9).
 */
export function createPgLeadStore(): LeadStore {
  return {
    async createLeadAndEnqueueOwnerNotification(
      input: PersistLeadInput,
    ): Promise<PersistLeadResult> {
      try {
        const res = await withAnonymousFallback(input.sessionToken, (sessionToken) =>
          query<{ created: boolean; lead_id: string | null }>(
            `SELECT created, lead_id
               FROM public.lead_create(
                 $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12,
                 $13, $14, $15, $16, $17
               )`,
            [
              input.listingSlug,
              sessionToken,
              input.visitorId,
              input.name,
              input.phoneE164,
              input.email,
              input.zalo,
              input.message,
              input.preferredTime,
              input.source,
              input.context ? JSON.stringify(input.context) : null,
              input.conversationId,
              input.consentNoticeVersion,
              input.consentNoticeDigest,
              input.contactHash,
              input.ipHash,
              input.locale,
            ],
            "app",
          ),
        );
        const row = res.rows[0];
        return row
          ? { found: true, created: row.created, leadId: row.lead_id }
          : { found: false, missing: "listing" };
      } catch (error) {
        if (hasSqlState(error, CONVERSATION_NOT_FOUND)) {
          return { found: false, missing: "conversation" };
        }
        throw error;
      }
    },
  };
}

/**
 * In-memory lead store for offline unit tests, mirroring the exact PG unique constraint
 * and atomic outbox enqueue behavior.
 */
export function createInMemoryLeadStore(options: {
  listings: readonly LeadListingTarget[];
  outbox: OutboxStore;
  /** Session token to account id; any other token is treated as anonymous. */
  sessions?: ReadonlyMap<string, string>;
}): LeadStore & { leads: LeadRecord[] } {
  const leads: LeadRecord[] = [];

  return {
    leads,

    async createLeadAndEnqueueOwnerNotification(
      input: PersistLeadInput,
    ): Promise<PersistLeadResult> {
      const listing = options.listings.find(
        (l) => l.slug === input.listingSlug && l.status === "published",
      );
      if (!listing) {
        return { found: false, missing: "listing" };
      }
      const accountId =
        (input.sessionToken && options.sessions?.get(input.sessionToken)) || null;

      const duplicate = leads.some(
        (l) =>
          l.listing_id === listing.id &&
          l.created_day === input.createdDay &&
          l.contact_hash.equals(input.contactHash),
      );
      if (duplicate) {
        return { found: true, created: false, leadId: null };
      }

      const leadId = randomUUID();
      leads.push({
        id: leadId,
        listing_id: listing.id,
        account_id: accountId,
        visitor_id: accountId ? null : input.visitorId,
        name: input.name,
        phone_e164: input.phoneE164,
        email: input.email,
        zalo: input.zalo,
        message: input.message,
        preferred_time: input.preferredTime,
        source: input.source,
        context: input.context,
        consent_notice_version: input.consentNoticeVersion,
        consent_notice_digest: input.consentNoticeDigest,
        consented_at: input.consentedAt,
        contact_hash: input.contactHash,
        created_day: input.createdDay,
        status: "new",
        ip_hash: input.ipHash,
        created_at: input.consentedAt,
      });

      await options.outbox.enqueue({
        recipientAccountId: listing.ownerAccountId,
        channel: "email",
        template: "owner_new_lead",
        payload: {
          listing_id: listing.id,
          listing_slug: listing.slug,
          lead_id: leadId,
          locale: input.locale,
        },
        dedupeKey: `owner_new_lead:${leadId}`,
      });

      return { found: true, created: true, leadId };
    },
  };
}

export interface LeadRouteOptions {
  store?: LeadStore;
  turnstileVerifier?: TurnstileVerifier;
  turnstileFetch?: typeof fetch;
  rateLimitExecutor?: RateLimitExecutor;
  rateLimitSecret?: string;
  identityPepper?: string;
  /** The verified Better Auth session behind the request, if any. */
  resolveSession?: (request: Request) => Promise<VerifiedSession | null>;
  allowedOrigins?: readonly string[];
  now?: () => Date;
}

export async function handleLeadsPost(
  request: Request,
  options: LeadRouteOptions = {},
): Promise<NextResponse> {
  const allowedOrigins = options.allowedOrigins ?? resolveTrustedOrigins();
  if (!verifyMutationOrigin(request, allowedOrigins)) {
    return NextResponse.json(
      { ok: false, error: "invalid_origin" },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const clientIp = extractTrustedClientIp(request);

  // Extract Turnstile token before strict body validation so missing/invalid Turnstile
  // consistently returns HTTP 403 (§6.2 T29, §8.2 A5 gate).
  const rawToken =
    rawBody &&
    typeof rawBody === "object" &&
    "turnstile_token" in rawBody &&
    typeof (rawBody as Record<string, unknown>).turnstile_token === "string"
      ? ((rawBody as Record<string, unknown>).turnstile_token as string)
      : request.headers.get("x-turnstile-token") ?? undefined;

  const turnstile = await verifyTurnstileToken({
    token: rawToken,
    expectedAction: "lead_submit",
    remoteIp: clientIp,
    verifier: options.turnstileVerifier,
    fetchImpl: options.turnstileFetch,
  });

  if (!turnstile.ok) {
    const rawLocale =
      rawBody &&
      typeof rawBody === "object" &&
      (rawBody as Record<string, unknown>).locale === "en"
        ? "en"
        : "vi";
    const copy = getLocaleCopy(rawLocale);
    return NextResponse.json(
      {
        ok: false,
        error: "turnstile_failed",
        reason: turnstile.reason,
        message: copy.listing.lead_form.turnstile_error,
      },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const parsed = leadRequestSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        ok: false,
        error: "validation_error",
        issues: parsed.error.issues.map((i) => ({
          path: i.path.join("."),
          message: i.message,
        })),
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const data = parsed.data;
  const copy = getLocaleCopy(data.locale);

  const phoneE164 = data.phone ? normalizePhoneToE164(data.phone) : null;
  const normalizedEmail = data.email ? normalizeDeliveryEmail(data.email) : null;

  if (data.phone && !phoneE164) {
    return NextResponse.json(
      { ok: false, error: "invalid_phone" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  if (data.email && !normalizedEmail) {
    return NextResponse.json(
      { ok: false, error: "invalid_email" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }
  if (!phoneE164 && !normalizedEmail) {
    return NextResponse.json(
      {
        ok: false,
        error: "contact_required",
        message: copy.listing.lead_form.contact_required_error,
      },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  // Rate limit (`lead` bucket: 5 per hour per IP, §6.3)
  const rl = await checkRateLimit({
    rule: RATE_LIMIT_RULES.lead,
    identifier: clientIp,
    executor: options.rateLimitExecutor,
    secret: options.rateLimitSecret,
  });

  if (!rl.allowed) {
    return NextResponse.json(
      {
        ok: false,
        error: "rate_limited",
        message: copy.common.rate_limited,
      },
      { status: 429, headers: { "Cache-Control": "no-store" } },
    );
  }

  const now = (options.now ?? (() => new Date()))();
  const pepper = options.identityPepper ?? resolveIdentityPepper();
  const session = (await options.resolveSession?.(request)) ?? null;

  const contactHash = computeLeadContactHash(phoneE164, normalizedEmail, pepper);
  const ipHash = computeHmacSha256Buffer(pepper, `ip:${clientIp}`);
  const noticeDigest = sha256Hex(copy.listing.lead_form.privacy_notice);

  const { conversation_id, ...view } = data.context ?? {};
  const context = data.context ? view : null;

  const store = options.store ?? createPgLeadStore();
  const result = await store.createLeadAndEnqueueOwnerNotification({
    listingSlug: data.slug,
    sessionToken: session?.sessionToken ?? null,
    visitorId: data.visitor_id ?? randomUUID(),
    conversationId: conversation_id ?? null,
    name: data.name.trim(),
    phoneE164,
    email: normalizedEmail,
    zalo: data.zalo?.trim() || null,
    message: data.message ? scrubVisitorText(data.message, 1000) : null,
    preferredTime: data.preferred_time?.trim() || null,
    source: data.source,
    context: data.intent ? { ...context, intent: data.intent } : context,
    consentNoticeVersion: LEAD_CONSENT_NOTICE_VERSION,
    consentNoticeDigest: noticeDigest,
    consentedAt: now,
    contactHash,
    createdDay: getVietnamCalendarDay(now),
    ipHash,
    locale: data.locale,
  });

  if (!result.found) {
    return NextResponse.json(
      { ok: false, error: `${result.missing}_not_found` },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  // Always return the EXACT same generic acknowledgement on both first insert and duplicate
  // so callers can never tell whether a contact already submitted a lead today (§3.4.9).
  return NextResponse.json(
    {
      ok: true,
      status: "received",
      title: copy.listing.lead_form.success_title,
      message: copy.listing.lead_form.success_body,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}

export type OwnerLead = Pick<LeadRecord,
  "name" | "phone_e164" | "email" | "zalo" | "message" | "preferred_time"
> & { title: string; intent: LeadRequestPayload["intent"]; consented_at: Date; created_at: Date };

/**
 * One lead with its contact details. PostgreSQL decides from the session who may read it
 * (the lister or a delegate of theirs) and records the access. Null for everything else:
 * missing, expired, not theirs, or a session that is no longer valid.
 */
export async function loadOwnerLead(id: string, sessionToken: string): Promise<OwnerLead | null> {
  try {
    const res = await query<OwnerLead>(
      `SELECT title, name, phone_e164, email, zalo, message, preferred_time, consented_at, created_at, intent
         FROM public.account_get_lead($1::text, $2::uuid)`,
      [sessionToken, id],
    );
    return res.rows[0] ?? null;
  } catch (error) {
    if (hasSqlState(error, RESOURCE_NOT_FOUND)) return null;
    throw error;
  }
}
