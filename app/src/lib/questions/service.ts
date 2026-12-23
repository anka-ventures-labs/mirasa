import { detectPiiOrUnitLeak } from "@/lib/turn/redact";
import { randomUUID } from "node:crypto";
import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { normalizeDeliveryEmail } from "@/lib/auth/email-canonical";
import {
  CONVERSATION_NOT_FOUND,
  hasSqlState,
  REQUEST_REJECTED,
  RESOURCE_CONFLICT,
  RESOURCE_NOT_FOUND,
  withAnonymousFallback,
  type VerifiedSession,
} from "@/lib/auth/session-rpc";
import { query } from "@/lib/db/pool";
import { verifyTurnstileToken, type TurnstileVerifier } from "@/lib/leads/turnstile";
import { getFieldDefinition, getLocaleCopy } from "@/lib/mira/contracts";
import {
  containsUnsafeHtml,
  normalizeForMatching,
  scrubVisitorText,
} from "@/lib/mira/normalize";
import { detectFieldKeys } from "@/lib/mira/quick-match";
import type {
  FactEntry,
  FaqEntry,
  I18nText,
  ListingDossierV1,
  Locale,
} from "@/lib/mira/types";
import type { OutboxStore } from "@/lib/notify/types";
import {
  checkRateLimit,
  RATE_LIMIT_RULES,
  type RateLimitExecutor,
} from "@/lib/ratelimit";
import {
  extractTrustedClientIp,
  sha256Buffer,
  sha256Hex,
  verifyMutationOrigin,
} from "@/lib/security/verify";
import { rebuildListingDossier, validateAndFormatPromotedFact } from "./dossier-builder";
import {
  DEFAULT_REPLY_TOKEN_TTL_MS,
  generateReplyTokenPair,
  hashReplyToken,
  verifyReplyToken,
  type ReplyTokenStore,
} from "./reply-token";

export const QUESTION_NOTIFY_NOTICE_VERSION = "mirasa-question-notify/1";

export const questionCreateSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, "Invalid listing slug"),
    question_text: z.string().trim().min(1).max(500),
    field_key: z
      .string()
      .trim()
      .regex(/^[a-z][a-z0-9_]{1,63}$/)
      .nullable()
      .optional(),
    locale: z.enum(["vi", "en"]).default("vi"),
    visitor_id: z.string().uuid().optional(),
    conversation_id: z.string().uuid().optional(),
    notify_email: z.string().trim().max(254).optional(),
    notify_opt_in: z.boolean().optional(),
    turnstile_token: z.string().optional(),
  })
  .strict();

export const questionReplySchema = z
  .object({
    /** The question by its ID (`/account/questions/<id>`) or by an emailed link, not both. */
    question_id: z.string().uuid().optional(),
    token: z.string().trim().min(16).max(256).optional(),
    action: z.enum(["reply", "dismiss"]).default("reply"),
    answer_text: z.string().trim().max(1000).optional(),
    promote: z.boolean().default(false),
    fact_state: z.enum(["confirmed", "excluded"]).default("confirmed"),
    fact_value: z.unknown().optional(),
    fact_note_vi: z.string().trim().max(500).optional(),
    fact_note_en: z.string().trim().max(500).optional(),
    expected_dossier_version: z.number().int().min(1),
    /** The recorded fact the owner saw, or null when nothing was recorded. */
    expected_fact_id: z.string().uuid().nullable().default(null),
    /** From the preview. Without it, `promote` only returns what would be published. */
    confirmation: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    /** One per answer; a retry repeats it. */
    idempotency_key: z.string().regex(/^[A-Za-z0-9_.:-]{8,128}$/),
  })
  .strict()
  .refine((v) => (v.question_id === undefined) !== (v.token === undefined), { path: ["question_id"], message: "Name one question" });

export type QuestionStatus =
  | "open"
  | "sent"
  | "answered"
  | "published"
  | "dismissed"
  | "spam";

export interface ListingQuestionRecord {
  id: string;
  listing_id: string;
  field_key: string | null;
  question_text: string;
  dedupe_hash: Buffer;
  locale: Locale;
  status: QuestionStatus;
  answer_text: string | null;
  answer_fact_id: string | null;
  answer_faq_id: string | null;
  first_asked_at: Date;
  sent_at: Date | null;
  answered_at: Date | null;
}

export interface QuestionAskerRecord {
  question_id: string;
  asker_key: string;
  account_id: string | null;
  visitor_id: string | null;
  conversation_id: string | null;
  notify_email: string | null;
  notify_consented_at: Date | null;
  notify_verified_at: Date | null;
  notice_version: string | null;
  notice_digest: string | null;
  asked_at: Date;
  notified_at: Date | null;
}

export interface ListingFactRecord {
  id: string;
  listing_id: string;
  field_key: string;
  state: "confirmed" | "excluded" | "unknown" | "withheld";
  value: unknown;
  display_vi: string | null;
  display_en: string | null;
  note_vi: string | null;
  note_en: string | null;
  provenance: string | null;
  source_ref: string | null;
  confirmed_by: string | null;
  confirmed_at: Date | null;
  superseded_at: Date | null;
  created_at: Date;
}

export interface ListingFaqRecord {
  id: string;
  listing_id: string;
  field_key: string | null;
  question_vi: string | null;
  question_en: string | null;
  answer_vi: string | null;
  answer_en: string | null;
  source_question_id: string | null;
  status: "published" | "hidden";
  created_at: Date;
}

export interface QuestionReplyView {
  questionId: string;
  listingId: string;
  listingSlug: string;
  listingTitle: string;
  fieldKey: string | null;
  questionText: string;
  locale: Locale;
  status: QuestionStatus;
  askerCount: number;
  dossierVersion: number;
  unitPrecision: ListingDossierV1["unit_precision"];
  propertyType: ListingDossierV1["property_type"];
  /** The fact on record for `fieldKey`. Publishing must name it. */
  currentFactId: string | null;
  /** False for a fact about the home when the viewer is not its owner. */
  canPublish: boolean;
}

export interface OwnerQuestionView extends QuestionReplyView {
  listingShortId: string;
  /** What was answered, once it was. */
  answerText: string | null;
}

/**
 * Compute deterministic dedupe hash for equivalent open questions on a listing (§3.4.9, §5.3.4).
 * - Registry field questions deduplicate by `field:<key>:v<dossier_version>` across VI/EN phrasings.
 * - Free-text out-of-registry questions deduplicate by normalized ASCII-folded text + version.
 */
export function computeQuestionDedupeHash(input: {
  fieldKey: string | null;
  scrubbedText: string;
  dossierVersion: number;
}): Buffer {
  const canonical = input.fieldKey
    ? `field:${input.fieldKey}:v${input.dossierVersion}`
    : `text:${normalizeForMatching(input.scrubbedText)}:v${input.dossierVersion}`;
  return sha256Buffer(canonical);
}

export interface CreateQuestionInput {
  listingSlug: string;
  questionText: string;
  explicitFieldKey: string | null;
  locale: Locale;
  /** Verified session token, or null for an anonymous visitor. Never log it. */
  sessionToken: string | null;
  /** Stored only when no account is resolved from the session. */
  visitorId: string;
  /** Checked against the session's account and this listing; ignored when anonymous. */
  conversationId: string | null;
  notifyEmail: string | null;
  notifyConsentedAt: Date | null;
  noticeVersion: string | null;
  noticeDigest: string | null;
  now: Date;
}

export type CreateQuestionResult =
  | { found: false; missing: "listing" | "conversation" }
  | {
      found: true;
      created: boolean;
      questionId: string;
      fieldKey: string | null;
      askerSubscribed: boolean;
      outboxEnqueued: boolean;
      /**
       * Raw reply token returned ONLY on initial creation for internal email/test dispatch.
       * NEVER sent to the public visitor HTTP response!
       */
      rawReplyTokenForDispatch: string | null;
      replyTokenHash: string | null;
    };

export interface OwnerReplyInput {
  /** Verified session token. PostgreSQL derives the account and its rights. Never log it. */
  sessionToken: string;
  /** Exactly one of the two names the question. Neither carries any right. */
  questionId?: string;
  rawToken?: string;
  action: "reply" | "dismiss";
  answerText: string | null;
  promote: boolean;
  factState: "confirmed" | "excluded";
  factValue: unknown;
  factNoteVi: string | null;
  factNoteEn: string | null;
  expectedDossierVersion: number;
  expectedFactId: string | null;
  confirmation: string | null;
  idempotencyKey: string;
  now: Date;
}

export type OwnerReplyResult =
  | {
      ok: true;
      action: "answered" | "published" | "dismissed";
      questionId: string;
      dossierVersion: number;
      factId: string | null;
      faqId: string | null;
      notifiedAskersCount: number;
    }
  | {
      /** Nothing was written. This is what the page will say once `confirmation` is sent back. */
      ok: true;
      action: "preview";
      confirmation: string;
      question: string;
      answer: string;
      display: I18nText | null;
    }
  | {
      ok: false;
      status: 400 | 403 | 404 | 409;
      error: string;
    };

export interface QuestionStore {
  createOrJoinQuestion(input: CreateQuestionInput): Promise<CreateQuestionResult>;
  /**
   * The question a reply link names, if this session may answer it. Null for everything
   * else, with no reason given: unknown or expired link, somebody else's, bad session.
   */
  getReplyView(sessionToken: string, rawToken: string, now?: Date): Promise<QuestionReplyView | null>;
  /** The same, by the question's own ID. */
  getOwnerQuestion(sessionToken: string, questionId: string): Promise<OwnerQuestionView | null>;
  submitOwnerReply(input: OwnerReplyInput): Promise<OwnerReplyResult>;
}

function findOwnerQuestion(store: QuestionStore, input: OwnerReplyInput): Promise<QuestionReplyView | null> {
  return input.questionId
    ? store.getOwnerQuestion(input.sessionToken, input.questionId)
    : store.getReplyView(input.sessionToken, input.rawToken ?? "", input.now);
}

const REPLY_NOT_FOUND: OwnerReplyResult = { ok: false, status: 404, error: "not_found" };

/** What PostgreSQL refused, as an HTTP result; anything unexpected keeps throwing. */
function ownerReplyFailure(error: unknown): OwnerReplyResult {
  if (hasSqlState(error, RESOURCE_NOT_FOUND)) return REPLY_NOT_FOUND;
  if (hasSqlState(error, "MR003")) return { ok: false, status: 409, error: "stale_dossier_version" };
  const code = error instanceof Error ? error.message : "";
  if (hasSqlState(error, RESOURCE_CONFLICT)) return { ok: false, status: 409, error: code };
  if (hasSqlState(error, REQUEST_REJECTED)) {
    return { ok: false, status: code === "property_owner_required" ? 403 : 400, error: code };
  }
  throw error;
}

/**
 * PostgreSQL store. Every call is one function under `mirasa_app`; rights, locks and the
 * published page are decided inside the database (migrations 012, 015 and 018).
 */
export function createPgQuestionStore(): QuestionStore {
  return {
    async createOrJoinQuestion(
      input: CreateQuestionInput,
    ): Promise<CreateQuestionResult> {
      // Migration 012: the function takes the listing lock, computes the same hash as
      // computeQuestionDedupeHash, joins or opens the question, and subscribes the
      // asker. question_owner_notice queues the owner email in that transaction. Only
      // the delivery worker issues a reply token, so the app never sees the secret.
      try {
        const res = await withAnonymousFallback(input.sessionToken, (sessionToken) =>
          query<{
            question_id: string;
            field_key: string | null;
            created: boolean;
            asker_subscribed: boolean;
          }>(
            `SELECT question_id, field_key, created, asker_subscribed
               FROM public.question_create_or_join(
                 $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
               )`,
            [
              input.listingSlug,
              sessionToken,
              input.visitorId,
              input.conversationId,
              input.questionText,
              normalizeForMatching(input.questionText),
              input.explicitFieldKey,
              input.locale,
              input.notifyEmail,
              input.noticeVersion,
              input.noticeDigest,
            ],
            "app",
          ),
        );
        const row = res.rows[0];
        if (!row) return { found: false, missing: "listing" };
        return {
          found: true,
          created: row.created,
          questionId: row.question_id,
          fieldKey: row.field_key,
          askerSubscribed: row.asker_subscribed,
          outboxEnqueued: row.created,
          rawReplyTokenForDispatch: null,
          replyTokenHash: null,
        };
      } catch (error) {
        if (hasSqlState(error, CONVERSATION_NOT_FOUND)) {
          return { found: false, missing: "conversation" };
        }
        throw error;
      }
    },

    async getReplyView(sessionToken: string, rawToken: string) {
      try {
        const res = await query<OwnerQuestionRow>(`SELECT * FROM public.owner_question_by_link($1::text, $2::text)`, [
          sessionToken,
          hashReplyToken(rawToken),
        ]);
        const row = res.rows[0];
        return row ? toReplyView(row) : null;
      } catch (error) {
        if (hasSqlState(error, RESOURCE_NOT_FOUND)) return null;
        throw error;
      }
    },

    async getOwnerQuestion(sessionToken: string, questionId: string) {
      try {
        const res = await query<OwnerQuestionRow & { listing_short_id: string; answer_text: string | null }>(
          `SELECT * FROM public.account_get_question($1::text, $2::uuid)`,
          [sessionToken, questionId],
        );
        const row = res.rows[0];
        return row ? { ...toReplyView(row), listingShortId: row.listing_short_id, answerText: row.answer_text } : null;
      } catch (error) {
        if (hasSqlState(error, RESOURCE_NOT_FOUND)) return null;
        throw error;
      }
    },

    async submitOwnerReply(input: OwnerReplyInput): Promise<OwnerReplyResult> {
      const view = await findOwnerQuestion(this, input);
      if (!view) return REPLY_NOT_FOUND;
      const answerText = input.answerText?.trim() || null;
      const publish = input.action === "reply" && input.promote;

      // The same checks run again in PostgreSQL. Here they give a precise error early, catch
      // more kinds of personal data, and supply the locked wording of a choice.
      let fact: Extract<ReturnType<typeof validateAndFormatPromotedFact>, { ok: true }> | null = null;
      if (publish) {
        const prose = JSON.stringify([view.questionText, answerText, input.factValue, input.factNoteVi, input.factNoteEn]);
        if (detectPiiOrUnitLeak(prose, []).length) {
          return { ok: false, status: 400, error: "private_answer_content" };
        }
        if (view.fieldKey) {
          const validated = validateAndFormatPromotedFact({
            fieldKey: view.fieldKey,
            state: input.factState,
            value: input.factValue,
            answerText: answerText ?? "",
            noteVi: input.factNoteVi ?? undefined,
            noteEn: input.factNoteEn ?? undefined,
            unitPrecision: view.unitPrecision,
            propertyType: view.propertyType,
            questionId: view.questionId,
            confirmedDate: input.now.toISOString().slice(0, 10),
          });
          if (!validated.ok) return { ok: false, status: 400, error: validated.error };
          fact = validated;
        }
      }
      const isChoice = fact?.entry.state === "confirmed" && fact.fieldDef.value_kind === "enum";

      try {
        const res = await query<{ result: AnswerResultRow }>(
          `SELECT public.owner_answer_question(
             $1::text, $2::uuid, $3::text, $4::text, $5::integer, $6::text, $7::text, $8::jsonb,
             $9::text, $10::text, $11::text, $12::text, $13::uuid, $14::text) AS result`,
          [
            input.sessionToken,
            view.questionId,
            input.idempotencyKey,
            input.action === "dismiss" ? "dismiss" : publish ? "publish" : "answer",
            input.expectedDossierVersion,
            input.action === "dismiss" ? null : answerText,
            fact ? fact.entry.state : null,
            fact?.entry.state === "confirmed" ? JSON.stringify(fact.entry.value) : null,
            isChoice ? fact!.displayVi : null,
            isChoice ? fact!.displayEn : null,
            fact?.noteVi ?? null,
            fact?.noteEn ?? null,
            fact ? input.expectedFactId : null,
            publish ? input.confirmation : null,
          ],
        );
        const result = res.rows[0].result;
        if (result.outcome === "preview") {
          return {
            ok: true,
            action: "preview",
            confirmation: result.confirmation,
            question: result.question,
            answer: result.answer,
            display: result.display,
          };
        }
        return {
          ok: true,
          action: result.outcome,
          questionId: result.question_id,
          dossierVersion: result.dossier_version,
          factId: result.fact_id,
          faqId: result.faq_id,
          notifiedAskersCount: result.notified_askers,
        };
      } catch (error) {
        return ownerReplyFailure(error);
      }
    },
  };
}

interface OwnerQuestionRow {
  question_id: string;
  listing_id: string;
  listing_slug: string;
  listing_title: string;
  field_key: string | null;
  question_text: string;
  locale: Locale;
  status: QuestionStatus;
  asker_count: string;
  dossier_version: number;
  unit_precision: ListingDossierV1["unit_precision"];
  property_type: ListingDossierV1["property_type"];
  current_fact_id: string | null;
  can_publish: boolean;
}

function toReplyView(row: OwnerQuestionRow): QuestionReplyView {
  return {
    questionId: row.question_id,
    listingId: row.listing_id,
    listingSlug: row.listing_slug,
    listingTitle: row.listing_title,
    fieldKey: row.field_key,
    questionText: row.question_text,
    locale: row.locale,
    status: row.status,
    askerCount: Number(row.asker_count),
    dossierVersion: row.dossier_version,
    unitPrecision: row.unit_precision,
    propertyType: row.property_type,
    currentFactId: row.current_fact_id,
    canPublish: row.can_publish,
  };
}

type AnswerResultRow =
  | { outcome: "preview"; confirmation: string; question: string; answer: string; display: I18nText | null }
  | {
      outcome: "answered" | "published" | "dismissed";
      question_id: string;
      dossier_version: number;
      fact_id: string | null;
      faq_id: string | null;
      notified_askers: number;
    };

export interface InMemoryListingState {
  id: string;
  slug: string;
  title: string;
  ownerAccountId: string;
  status: string;
  dossierVersion: number;
  dossier: ListingDossierV1;
}

/**
 * Full-fidelity in-memory question/fact/dossier store mirroring all PostgreSQL
 * unique indexes, locks, fact superseding, version increments, and outbox atomicity
 * for comprehensive offline testing.
 */
export function createInMemoryQuestionStore(options: {
  listings: InMemoryListingState[];
  outbox: OutboxStore;
  tokenStore: ReplyTokenStore;
  /** Session token to account id; any other token is treated as anonymous. */
  sessions?: ReadonlyMap<string, string>;
}): QuestionStore & {
  listings: InMemoryListingState[];
  questions: ListingQuestionRecord[];
  askers: QuestionAskerRecord[];
  facts: ListingFactRecord[];
  faqs: ListingFaqRecord[];
  dossiers: Array<{ listing_id: string; version: number; body: ListingDossierV1; sha256: string }>;
} {
  const questions: ListingQuestionRecord[] = [];
  const askers: QuestionAskerRecord[] = [];
  const facts: ListingFactRecord[] = [];
  const faqs: ListingFaqRecord[] = [];
  const dossiers: Array<{
    listing_id: string;
    version: number;
    body: ListingDossierV1;
    sha256: string;
  }> = [];

  // Seed initial facts and dossier snapshots from listings
  for (const listing of options.listings) {
    dossiers.push({
      listing_id: listing.id,
      version: listing.dossierVersion,
      body: structuredClone(listing.dossier),
      sha256: sha256Hex(JSON.stringify(listing.dossier)),
    });
    for (const [fieldKey, entry] of Object.entries(listing.dossier.fields)) {
      facts.push({
        id: randomUUID(),
        listing_id: listing.id,
        field_key: fieldKey,
        state: entry.state,
        value:
          entry.state === "confirmed" || entry.state === "excluded"
            ? (entry.value ?? null)
            : null,
        display_vi:
          entry.state === "confirmed" || entry.state === "excluded"
            ? (entry.display?.vi ?? null)
            : null,
        display_en:
          entry.state === "confirmed" || entry.state === "excluded"
            ? (entry.display?.en ?? null)
            : null,
        note_vi: null,
        note_en: null,
        provenance:
          entry.state === "confirmed" || entry.state === "excluded"
            ? entry.provenance
            : null,
        source_ref: null,
        confirmed_by: null,
        confirmed_at: null,
        superseded_at: null,
        created_at: new Date(),
      });
    }
  }

  return {
    listings: options.listings,
    questions,
    askers,
    facts,
    faqs,
    dossiers,

    async createOrJoinQuestion(
      input: CreateQuestionInput,
    ): Promise<CreateQuestionResult> {
      const listing = options.listings.find(
        (l) => l.slug === input.listingSlug && l.status === "published",
      );
      if (!listing) return { found: false, missing: "listing" };

      const dedupeHash = computeQuestionDedupeHash({
        fieldKey: input.explicitFieldKey,
        scrubbedText: input.questionText,
        dossierVersion: listing.dossierVersion,
      });

      // Mirrors partial unique index `open_question` WHERE status IN ('open', 'sent')
      const existing = questions.find(
        (q) =>
          q.listing_id === listing.id &&
          (q.status === "open" || q.status === "sent") &&
          q.dedupe_hash.equals(dedupeHash),
      );

      let question: ListingQuestionRecord;
      let created = false;
      let outboxEnqueued = false;
      let rawReplyTokenForDispatch: string | null = null;
      let replyTokenHash: string | null = null;

      if (existing) {
        question = existing;
      } else {
        question = {
          id: randomUUID(),
          listing_id: listing.id,
          field_key: input.explicitFieldKey,
          question_text: input.questionText,
          dedupe_hash: dedupeHash,
          locale: input.locale,
          status: "open",
          answer_text: null,
          answer_fact_id: null,
          answer_faq_id: null,
          first_asked_at: input.now,
          sent_at: null,
          answered_at: null,
        };
        questions.push(question);
        created = true;

        const pair = generateReplyTokenPair();
        rawReplyTokenForDispatch = pair.rawToken;
        replyTokenHash = pair.tokenHash;

        await options.tokenStore.saveHashedToken({
          tokenHash: pair.tokenHash,
          questionId: question.id,
          listingId: listing.id,
          ownerAccountId: listing.ownerAccountId,
          expiresAt: new Date(input.now.getTime() + DEFAULT_REPLY_TOKEN_TTL_MS),
          usedAt: null,
          createdAt: input.now,
        });

        const enq = await options.outbox.enqueue({
          recipientAccountId: listing.ownerAccountId,
          channel: "email",
          template: "owner_first_question",
          payload: {
            listing_id: listing.id,
            listing_slug: listing.slug,
            question_id: question.id,
            locale: input.locale,
          },
          dedupeKey: `owner_question:${question.id}`,
        });
        outboxEnqueued = enq.enqueued;
      }

      // Mirrors question_create_or_join: an anonymous call never changes a row that
      // already has an email; a different email becomes its own asker row.
      const accountId =
        (input.sessionToken && options.sessions?.get(input.sessionToken)) || null;
      const askerKey = accountId
        ? `account:${accountId}`
        : `visitor:${input.visitorId}`;
      const subscription = {
        notify_email: input.notifyEmail,
        notify_consented_at: input.notifyConsentedAt,
        notice_version: input.noticeVersion,
        notice_digest: input.noticeDigest,
      };
      const addAsker = (key: string) =>
        askers.push({
          question_id: question.id,
          asker_key: key,
          account_id: accountId,
          visitor_id: accountId ? null : input.visitorId,
          conversation_id: accountId ? input.conversationId : null,
          ...subscription,
          notify_verified_at: null,
          asked_at: input.now,
          notified_at: null,
        });

      const existingAsker = askers.find(
        (a) => a.question_id === question.id && a.asker_key === askerKey,
      );
      if (existingAsker && accountId) {
        existingAsker.conversation_id ??= input.conversationId;
      }
      if (!existingAsker) {
        addAsker(askerKey);
      } else if (input.notifyEmail) {
        if (accountId || existingAsker.notify_email === null) {
          Object.assign(existingAsker, subscription);
        } else if (
          !askers.some(
            (a) =>
              a.question_id === question.id &&
              a.visitor_id === input.visitorId &&
              a.notify_email === input.notifyEmail,
          )
        ) {
          addAsker(`${askerKey}:${randomUUID()}`);
        }
      }

      return {
        found: true,
        created,
        questionId: question.id,
        fieldKey: question.field_key,
        askerSubscribed: Boolean(
          (input.notifyEmail && input.notifyConsentedAt) ||
            (accountId && input.conversationId),
        ),
        outboxEnqueued,
        rawReplyTokenForDispatch,
        replyTokenHash,
      };
    },

    async getReplyView(sessionToken: string, rawToken: string, now: Date = new Date()) {
      const verified = await verifyReplyToken({ rawToken, store: options.tokenStore, now });
      return verified.ok ? this.getOwnerQuestion(sessionToken, verified.record.questionId) : null;
    },

    async getOwnerQuestion(sessionToken: string, questionId: string) {
      const question = questions.find((q) => q.id === questionId);
      const listing = options.listings.find((l) => l.id === question?.listing_id);
      if (!listing || !question || options.sessions?.get(sessionToken) !== listing.ownerAccountId) return null;
      return {
        questionId: question.id,
        listingId: listing.id,
        listingSlug: listing.slug,
        listingTitle: listing.title,
        fieldKey: question.field_key,
        questionText: question.question_text,
        locale: question.locale,
        status: question.status,
        askerCount: askers.filter((a) => a.question_id === question.id).length,
        dossierVersion: listing.dossierVersion,
        unitPrecision: listing.dossier.unit_precision,
        propertyType: listing.dossier.property_type,
        currentFactId:
          facts.find((f) => f.listing_id === listing.id && f.field_key === question.field_key && !f.superseded_at)?.id ?? null,
        canPublish: true,
        listingShortId: listing.slug.split("-").at(-1)!,
        answerText: question.answer_text,
      };
    },

    async submitOwnerReply(input: OwnerReplyInput): Promise<OwnerReplyResult> {
      const view = await findOwnerQuestion(this, input);
      if (!view) return REPLY_NOT_FOUND;
      const listing = options.listings.find((l) => l.id === view.listingId)!;
      const question = questions.find((q) => q.id === view.questionId)!;
      if (question.status !== "open" && question.status !== "sent") {
        return { ok: false, status: 409, error: "question_already_closed" };
      }

      if (listing.dossierVersion !== input.expectedDossierVersion) {
        return { ok: false, status: 409, error: "stale_dossier_version" };
      }

      if (input.action === "dismiss") {
        question.status = "dismissed";
        question.answered_at = input.now;
        if (input.rawToken) await options.tokenStore.markUsed(hashReplyToken(input.rawToken), input.now);
        return {
          ok: true,
          action: "dismissed",
          questionId: question.id,
          dossierVersion: listing.dossierVersion,
          factId: null,
          faqId: null,
          notifiedAskersCount: 0,
        };
      }

      const answerText = input.answerText?.trim() ?? "";
      if (!answerText || answerText.length > 1000 || containsUnsafeHtml(answerText)) {
        return { ok: false, status: 400, error: "invalid_answer_text" };
      }

      let factId: string | null = null;
      let faqId: string | null = null;
      let finalVersion = listing.dossierVersion;
      let finalStatus: "answered" | "published" = "answered";

      if (input.promote) {
        const updatedFields: Record<string, FactEntry> = {};
        const confirmedDate = input.now.toISOString().slice(0, 10);

        if (question.field_key) {
          const validated = validateAndFormatPromotedFact({
            fieldKey: question.field_key,
            state: input.factState,
            value: input.factValue,
            answerText,
            noteVi: input.factNoteVi ?? undefined,
            noteEn: input.factNoteEn ?? undefined,
            unitPrecision: listing.dossier.unit_precision,
            propertyType: listing.dossier.property_type,
            questionId: question.id,
            confirmedDate,
          });
          if (!validated.ok) {
            return { ok: false, status: 400, error: validated.error };
          }

          if (input.expectedFactId !== view.currentFactId) {
            return { ok: false, status: 409, error: "stale_fact" };
          }
          if (!input.confirmation) {
            return { ok: true, action: "preview", confirmation: sha256Hex(input.idempotencyKey), question: question.question_text,
              answer: answerText, display: validated.entry.display ?? null };
          }

          // Supersede current fact
          for (const f of facts) {
            if (
              f.listing_id === listing.id &&
              f.field_key === question.field_key &&
              f.superseded_at === null
            ) {
              f.superseded_at = input.now;
            }
          }

          factId = randomUUID();
          facts.push({
            id: factId,
            listing_id: listing.id,
            field_key: question.field_key,
            state: validated.entry.state,
            value: validated.dbValue,
            display_vi: validated.displayVi,
            display_en: validated.displayEn,
            note_vi: validated.noteVi,
            note_en: validated.noteEn,
            provenance: "owner_qa_reply",
            source_ref: question.id,
            confirmed_by: listing.ownerAccountId,
            confirmed_at: input.now,
            superseded_at: null,
            created_at: input.now,
          });
          updatedFields[question.field_key] = validated.entry;
        }

        faqId = randomUUID();
        faqs.push({
          id: faqId,
          listing_id: listing.id,
          field_key: question.field_key,
          question_vi: question.question_text,
          question_en: question.question_text,
          answer_vi: answerText,
          answer_en: answerText,
          source_question_id: question.id,
          status: "published",
          created_at: input.now,
        });

        const appendedFaq: FaqEntry = {
          id: faqId,
          field_key: question.field_key,
          question: { vi: question.question_text, en: question.question_text },
          answer: { vi: answerText, en: answerText },
          answered_at: input.now.toISOString(),
        };

        finalVersion = listing.dossierVersion + 1;
        const rebuilt = rebuildListingDossier({
          previousDossier: listing.dossier,
          nextVersion: finalVersion,
          updatedFields,
          appendedFaq,
          now: input.now,
        });

        listing.dossierVersion = finalVersion;
        listing.dossier = rebuilt.dossier;
        dossiers.push({
          listing_id: listing.id,
          version: finalVersion,
          body: structuredClone(rebuilt.dossier),
          sha256: rebuilt.sha256,
        });

        finalStatus = "published";
      }

      question.status = finalStatus;
      question.answer_text = answerText;
      question.answer_fact_id = factId;
      question.answer_faq_id = faqId;
      question.answered_at = input.now;

      let notifiedAskersCount = 0;
      const subscribedAskers = askers.filter(
        (a) =>
          a.question_id === question.id &&
          ((a.notify_email !== null && a.notify_consented_at !== null) ||
            (a.account_id !== null && a.conversation_id !== null)),
      );

      for (const asker of subscribedAskers) {
        const canEmail = Boolean(asker.notify_email && asker.notify_consented_at);
        const enq = await options.outbox.enqueue({
          recipientAccountId: asker.account_id,
          recipientAddress: canEmail ? asker.notify_email : null,
          channel: "email",
          template: "asker_answer",
          payload: {
            listing_id: listing.id,
            listing_slug: listing.slug,
            question_id: question.id,
            asker_key: asker.asker_key,
            locale: question.locale,
          },
          dedupeKey: `asker_answer:${question.id}:${asker.asker_key}:v${finalVersion}`,
        });
        if (enq.enqueued) {
          notifiedAskersCount += 1;
        }
        asker.notified_at = input.now;
      }

      if (input.rawToken) await options.tokenStore.markUsed(hashReplyToken(input.rawToken), input.now);

      return {
        ok: true,
        action: finalStatus,
        questionId: question.id,
        dossierVersion: finalVersion,
        factId,
        faqId,
        notifiedAskersCount,
      };
    },
  };
}

export interface QuestionsPostOptions {
  store?: QuestionStore;
  turnstileVerifier?: TurnstileVerifier;
  turnstileFetch?: typeof fetch;
  rateLimitExecutor?: RateLimitExecutor;
  rateLimitSecret?: string;
  /** The verified Better Auth session behind the request, if any. */
  resolveSession?: (request: Request) => Promise<VerifiedSession | null>;
  allowedOrigins?: readonly string[];
  now?: () => Date;
  /**
   * Optional hook for tests/dispatch inspection; never exposed in HTTP response.
   */
  onQuestionCreated?: (info: {
    questionId: string;
    rawReplyToken: string;
    replyTokenHash: string;
  }) => void;
}

export async function handleQuestionsPost(
  request: Request,
  options: QuestionsPostOptions = {},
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
  const rawToken =
    rawBody &&
    typeof rawBody === "object" &&
    "turnstile_token" in rawBody &&
    typeof (rawBody as Record<string, unknown>).turnstile_token === "string"
      ? ((rawBody as Record<string, unknown>).turnstile_token as string)
      : request.headers.get("x-turnstile-token") ?? undefined;

  const turnstile = await verifyTurnstileToken({
    token: rawToken,
    expectedAction: "question_submit",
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
        message: copy.listing.ask_owner.turnstile_error,
      },
      { status: 403, headers: { "Cache-Control": "no-store" } },
    );
  }

  const parsed = questionCreateSchema.safeParse(rawBody);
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

  if (data.field_key && !getFieldDefinition(data.field_key)) {
    return NextResponse.json(
      { ok: false, error: "unknown_field_key" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const scrubbed = scrubVisitorText(data.question_text, 500);
  if (!scrubbed) {
    return NextResponse.json(
      { ok: false, error: "empty_question" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  let notifyEmail: string | null = null;
  if (data.notify_email) {
    notifyEmail = normalizeDeliveryEmail(data.notify_email);
    if (!notifyEmail) {
      return NextResponse.json(
        { ok: false, error: "invalid_notify_email" },
        { status: 400, headers: { "Cache-Control": "no-store" } },
      );
    }
  }

  const session = (await options.resolveSession?.(request)) ?? null;

  // Rate limit (`question` bucket: 5 per day per visitor+listing, §6.3)
  const rateLimitId = `${session?.userId ?? clientIp}:${data.slug}`;
  const rl = await checkRateLimit({
    rule: RATE_LIMIT_RULES.question,
    identifier: rateLimitId,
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

  // Auto-resolve field_key deterministically when caller did not specify one
  let resolvedFieldKey: string | null = data.field_key ?? null;
  if (!resolvedFieldKey) {
    const detected = detectFieldKeys(scrubbed);
    if (detected.length === 1) {
      resolvedFieldKey = detected[0];
    }
  }

  const now = (options.now ?? (() => new Date()))();
  const optedIn = Boolean(notifyEmail && (data.notify_opt_in ?? true));
  const noticeDigest = optedIn
    ? sha256Hex(copy.listing.ask_owner.disclosure_notice)
    : null;

  const store = options.store ?? createPgQuestionStore();
  const result = await store.createOrJoinQuestion({
    listingSlug: data.slug,
    questionText: scrubbed,
    explicitFieldKey: resolvedFieldKey,
    locale: data.locale,
    sessionToken: session?.sessionToken ?? null,
    visitorId: data.visitor_id ?? randomUUID(),
    conversationId: data.conversation_id ?? null,
    notifyEmail: optedIn ? notifyEmail : null,
    notifyConsentedAt: optedIn ? now : null,
    noticeVersion: optedIn ? QUESTION_NOTIFY_NOTICE_VERSION : null,
    noticeDigest,
    now,
  });

  if (!result.found) {
    return NextResponse.json(
      { ok: false, error: `${result.missing}_not_found` },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (
    result.created &&
    result.rawReplyTokenForDispatch &&
    result.replyTokenHash &&
    options.onQuestionCreated
  ) {
    options.onQuestionCreated({
      questionId: result.questionId,
      rawReplyToken: result.rawReplyTokenForDispatch,
      replyTokenHash: result.replyTokenHash,
    });
  }

  return NextResponse.json(
    {
      ok: true,
      question_id: result.questionId,
      field_key: result.fieldKey,
      notify_subscribed: result.askerSubscribed,
      title: copy.listing.ask_owner.success_title,
      message: result.askerSubscribed
        ? copy.listing.ask_owner.success_with_notify
        : copy.listing.ask_owner.success_body,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}

export interface QuestionReplyPostOptions {
  store?: QuestionStore;
  /** The verified Better Auth session behind the request, if any. */
  resolveSession?: (request: Request) => Promise<VerifiedSession | null>;
  allowedOrigins?: readonly string[];
  now?: () => Date;
}

export async function handleQuestionReplyPost(
  request: Request,
  options: QuestionReplyPostOptions = {},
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

  const parsed = questionReplySchema.safeParse(rawBody);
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
  // Asked before the link is looked at, so a signed-out caller learns nothing about it.
  const session = (await options.resolveSession?.(request)) ?? null;
  if (!session) {
    return NextResponse.json(
      { ok: false, error: "signin_required" },
      { status: 401, headers: { "Cache-Control": "no-store" } },
    );
  }
  const now = (options.now ?? (() => new Date()))();

  const store = options.store ?? createPgQuestionStore();
  const result = await store.submitOwnerReply({
    sessionToken: session.sessionToken,
    questionId: data.question_id,
    rawToken: data.token,
    action: data.action,
    answerText: data.answer_text ?? null,
    promote: data.promote,
    factState: data.fact_state,
    factValue: data.fact_value,
    factNoteVi: data.fact_note_vi ?? null,
    factNoteEn: data.fact_note_en ?? null,
    expectedDossierVersion: data.expected_dossier_version,
    expectedFactId: data.expected_fact_id,
    confirmation: data.confirmation ?? null,
    idempotencyKey: data.idempotency_key,
    now,
  });

  if (!result.ok) {
    return NextResponse.json(
      { ok: false, error: result.error },
      { status: result.status, headers: { "Cache-Control": "no-store" } },
    );
  }

  if (result.action === "preview") {
    return NextResponse.json(result, { status: 200, headers: { "Cache-Control": "no-store" } });
  }

  return NextResponse.json(
    {
      ok: true,
      action: result.action,
      question_id: result.questionId,
      dossier_version: result.dossierVersion,
      fact_id: result.factId,
      faq_id: result.faqId,
      notified_askers_count: result.notifiedAskersCount,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
