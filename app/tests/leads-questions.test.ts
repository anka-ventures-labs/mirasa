import { afterEach, beforeEach, describe, expect, it } from "vitest";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import {
  createInMemoryLeadStore,
  handleLeadsPost,
} from "@/lib/leads/service";
import type { TurnstileVerifier } from "@/lib/leads/turnstile";
import { createResendMailAdapter } from "@/lib/mail/resend";
import { renderEmailTemplate } from "@/lib/mail/templates";
import type { MailMessage } from "@/lib/mail/types";
import { matchQuickQuestion } from "@/lib/mira/quick-match";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { createAtumChannelAdapter } from "@/lib/notify/atum-channel";
import { handleOutboxCronPost } from "@/lib/notify/cron-handler";
import { createEmailChannelAdapter } from "@/lib/notify/email-channel";
import {
  createInMemoryOutboxStore,
  createNotifyPort,
  processOutboxBatch,
} from "@/lib/notify/outbox-worker";
import type { NotificationContextResolver } from "@/lib/notify/types";
import { createInMemoryReplyTokenStore } from "@/lib/questions/reply-token";
import {
  createInMemoryQuestionStore,
  handleQuestionReplyPost,
  handleQuestionsPost,
} from "@/lib/questions/service";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";

const ORIGINAL_ENV = { ...process.env };
const OWNER_ID = "00000000-0000-4000-8000-000000000101";
const OTHER_USER_ID = "00000000-0000-4000-8000-000000000202";
const SESSIONS = new Map([["owner-session", OWNER_ID], ["other-session", OTHER_USER_ID]]);
const sessionOf = (sessionToken: string) => async () => ({ sessionToken, userId: `ba-${sessionToken}` });
const LISTING_ID = "0194b8e0-1615-7000-8000-000000000001";
const TEST_CRON_SECRET = "test-outbox-cron-secret-0123456789abcdef";
const TEST_PEPPER = "test-identity-pepper-0123456789abcdef";
const TEST_RL_SECRET = "test-rate-limit-secret-0123456789abcdef";

const acceptTurnstile: TurnstileVerifier = async ({ token }) =>
  token === "valid-turnstile-token"
    ? { ok: true, mode: "verified" }
    : { ok: false, reason: "invalid_token" };

function cloneZr3Dossier(): ListingDossierV1 {
  return structuredClone(zr3FixtureJson) as unknown as ListingDossierV1;
}

describe("Slice A5: Leads, Questions, Owner Reply Promotion & Outbox Worker", () => {
  beforeEach(() => {
    delete process.env.RESEND_API_KEY;
    delete process.env.ATUM_BOT_TOKEN;
    delete process.env.TURNSTILE_SECRET_KEY;
    delete process.env.MIRASA_TURNSTILE_BYPASS;
    process.env.CRON_SECRET = TEST_CRON_SECRET;
  });

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
  });

  describe("Lead Capture API (POST /api/leads)", () => {
    it("returns 403 when Turnstile token is missing or invalid", async () => {
      const outbox = createInMemoryOutboxStore();
      const leadStore = createInMemoryLeadStore({
        listings: [
          {
            id: LISTING_ID,
            slug: "zr3-1615",
            ownerAccountId: OWNER_ID,
            status: "published",
          },
        ],
        outbox,
      });

      const missingReq = new Request("http://127.0.0.1:3110/api/leads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:3110",
        },
        body: JSON.stringify({
          slug: "zr3-1615",
          name: "Minh Anh",
          phone: "0912 345 678",
          consent_accepted: true,
        }),
      });
      const missingRes = await handleLeadsPost(missingReq, {
        store: leadStore,
        turnstileVerifier: acceptTurnstile,
        rateLimitExecutor: createInMemoryRateLimitExecutor(),
        rateLimitSecret: TEST_RL_SECRET,
        identityPepper: TEST_PEPPER,
      });
      expect(missingRes.status).toBe(403);

      const invalidReq = new Request("http://127.0.0.1:3110/api/leads", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:3110",
        },
        body: JSON.stringify({
          slug: "zr3-1615",
          name: "Minh Anh",
          phone: "0912 345 678",
          consent_accepted: true,
          turnstile_token: "forged-token",
        }),
      });
      const invalidRes = await handleLeadsPost(invalidReq, {
        store: leadStore,
        turnstileVerifier: acceptTurnstile,
        rateLimitExecutor: createInMemoryRateLimitExecutor(),
        rateLimitSecret: TEST_RL_SECRET,
        identityPepper: TEST_PEPPER,
      });
      expect(invalidRes.status).toBe(403);
      expect(leadStore.leads).toHaveLength(0);
      expect(outbox.rows).toHaveLength(0);
    });

    it("persists lead + enqueues IDs-only outbox atomically and returns identical generic ack on duplicate", async () => {
      const outbox = createInMemoryOutboxStore();
      const leadStore = createInMemoryLeadStore({
        listings: [
          {
            id: LISTING_ID,
            slug: "zr3-1615",
            ownerAccountId: OWNER_ID,
            status: "published",
          },
        ],
        outbox,
      });
      const rl = createInMemoryRateLimitExecutor();
      const fixedNow = () => new Date("2026-12-21T10:00:00.000Z");

      const makeReq = (name: string) =>
        new Request("http://127.0.0.1:3110/api/leads", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            slug: "zr3-1615",
            name,
            phone: "0912 345 678",
            intent: "offer",
            message: "Muốn hẹn xem căn hộ cuối tuần này.",
            source: "page_form",
            consent_accepted: true,
            locale: "vi",
            turnstile_token: "valid-turnstile-token",
          }),
        });

      const firstRes = await handleLeadsPost(makeReq("Minh Anh"), {
        store: leadStore,
        turnstileVerifier: acceptTurnstile,
        rateLimitExecutor: rl,
        rateLimitSecret: TEST_RL_SECRET,
        identityPepper: TEST_PEPPER,
        now: fixedNow,
      });
      expect(firstRes.status).toBe(200);
      const firstBody = await firstRes.json();

      const dupRes = await handleLeadsPost(makeReq("Different Name"), {
        store: leadStore,
        turnstileVerifier: acceptTurnstile,
        rateLimitExecutor: rl,
        rateLimitSecret: TEST_RL_SECRET,
        identityPepper: TEST_PEPPER,
        now: fixedNow,
      });
      expect(dupRes.status).toBe(200);
      const dupBody = await dupRes.json();

      // Exact identical generic acknowledgement (never leaks existence or other submitter)
      expect(dupBody).toEqual(firstBody);
      expect(JSON.stringify(dupBody)).not.toContain("Minh Anh");
      expect(JSON.stringify(dupBody)).not.toContain("duplicate");

      // Only 1 lead row and 1 outbox row created
      expect(leadStore.leads).toHaveLength(1);
      expect(leadStore.leads[0].context).toMatchObject({ intent: "offer" });
      expect(leadStore.leads[0].phone_e164).toBe("+84912345678");
      expect(outbox.rows).toHaveLength(1);
      expect(outbox.rows[0].template).toBe("owner_new_lead");
      // Outbox payload carries IDs only — no phone, email, name, or message copy (§3.4.9)
      const outboxSerialized = JSON.stringify(outbox.rows[0].payload);
      expect(outboxSerialized).not.toContain("0912");
      expect(outboxSerialized).not.toContain("84912345678");
      expect(outboxSerialized).not.toContain("Minh Anh");
    });
  });

  describe("Unanswered Questions, Deduplication, Hashed Token & Owner Reply Promotion", () => {
    it("deduplicates repeat equivalent open questions into 1 row + 1 pending outbox while subscribing both askers, promotes unknown -> confirmed, rejects stale/wrong-owner/invalid tokens, and allows new question after dismissal", async () => {
      const outbox = createInMemoryOutboxStore();
      const tokenStore = createInMemoryReplyTokenStore();
      const dossier = cloneZr3Dossier();
      const qStore = createInMemoryQuestionStore({
        listings: [
          {
            id: LISTING_ID,
            slug: "zr3-1615",
            title: "Zurich 3 · 1615",
            ownerAccountId: OWNER_ID,
            status: "published",
            dossierVersion: 1,
            dossier,
          },
        ],
        outbox,
        tokenStore,
        sessions: SESSIONS,
      });
      const rl = createInMemoryRateLimitExecutor();
      const baseTime = new Date("2026-12-21T10:00:00.000Z");

      // 1. Missing Turnstile returns 403
      const noTurnstileRes = await handleQuestionsPost(
        new Request("http://127.0.0.1:3110/api/questions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            slug: "zr3-1615",
            question_text: "Phí quản lý bao nhiêu?",
          }),
        }),
        {
          store: qStore,
          turnstileVerifier: acceptTurnstile,
          rateLimitExecutor: rl,
          rateLimitSecret: TEST_RL_SECRET,
        },
      );
      expect(noTurnstileRes.status).toBe(403);

      // 2. Visitor A asks in Vietnamese (with PII that must be scrubbed!)
      let capturedReplyToken: string | null = null;
      let capturedTokenHash: string | null = null;

      const ask1Res = await handleQuestionsPost(
        new Request("http://127.0.0.1:3110/api/questions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            slug: "zr3-1615",
            question_text:
              "Phí quản lý mỗi tháng bao nhiêu? Gọi tôi 0912345678 hoặc a@test.com",
            locale: "vi",
            visitor_id: "11111111-1111-4111-8111-111111111111",
            notify_email: "asker1@example.com",
            notify_opt_in: true,
            turnstile_token: "valid-turnstile-token",
          }),
        }),
        {
          store: qStore,
          turnstileVerifier: acceptTurnstile,
          rateLimitExecutor: rl,
          rateLimitSecret: TEST_RL_SECRET,
          now: () => baseTime,
          onQuestionCreated: ({ rawReplyToken, replyTokenHash }) => {
            capturedReplyToken = rawReplyToken;
            capturedTokenHash = replyTokenHash;
          },
        },
      );
      expect(ask1Res.status).toBe(200);
      const ask1Body = (await ask1Res.json()) as Record<string, unknown>;
      expect(ask1Body.field_key).toBe("management_fee_vnd");
      expect(capturedReplyToken).toBeTruthy();
      expect(capturedTokenHash).toHaveLength(64);

      // Raw reply token MUST NEVER appear in HTTP response, tokenStore, question row, or outbox!
      expect(JSON.stringify(ask1Body)).not.toContain(capturedReplyToken!);
      expect(
        JSON.stringify([...tokenStore.recordsByHash.entries()]),
      ).not.toContain(capturedReplyToken!);
      expect(JSON.stringify(outbox.rows)).not.toContain(capturedReplyToken!);

      // PII scrubbed from stored question_text
      expect(qStore.questions[0].question_text).not.toContain("0912345678");
      expect(qStore.questions[0].question_text).not.toContain("a@test.com");

      // 3. Visitor B asks the equivalent unlisted question in English
      const ask2Res = await handleQuestionsPost(
        new Request("http://127.0.0.1:3110/api/questions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            slug: "zr3-1615",
            question_text: "How much is the monthly management fee?",
            locale: "en",
            visitor_id: "22222222-2222-4222-8222-222222222222",
            notify_email: "asker2@example.com",
            notify_opt_in: true,
            turnstile_token: "valid-turnstile-token",
          }),
        }),
        {
          store: qStore,
          turnstileVerifier: acceptTurnstile,
          rateLimitExecutor: rl,
          rateLimitSecret: TEST_RL_SECRET,
          now: () => new Date(baseTime.getTime() + 60_000),
        },
      );
      expect(ask2Res.status).toBe(200);
      const ask2Body = (await ask2Res.json()) as Record<string, unknown>;
      expect(ask2Body.question_id).toBe(ask1Body.question_id);

      // Assert deduplication invariant: 1 active question, 1 pending owner outbox, 2 subscribed askers!
      expect(qStore.questions).toHaveLength(1);
      expect(outbox.rows).toHaveLength(1);
      expect(qStore.askers).toHaveLength(2);

      // 4. Signed out (401) comes before any lookup; an unknown, expired or foreign link is the same 404; stale version (409)
      const wrongTokenRes = await handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            token: "wrong-token-0123456789abcdef",
            action: "reply",
            answer_text: "1,200,000 VND/month",
            expected_dossier_version: 1,
            idempotency_key: "reply-key-0001",
          }),
        }),
        { store: qStore, resolveSession: sessionOf("owner-session") },
      );
      expect(wrongTokenRes.status).toBe(404);

      const expiredTokenRes = await handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            token: capturedReplyToken!,
            action: "reply",
            answer_text: "1,200,000 VND/month",
            expected_dossier_version: 1,
            idempotency_key: "reply-key-0001",
          }),
        }),
        {
          store: qStore,
          resolveSession: sessionOf("owner-session"),
          // 15 days later -> expired
          now: () => new Date(baseTime.getTime() + 15 * 24 * 60 * 60 * 1000),
        },
      );
      expect(expiredTokenRes.status).toBe(404);

      const signedOut = (token: string) => handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3110" },
          body: JSON.stringify({
            token, action: "reply", answer_text: "1,200,000 VND/month", expected_dossier_version: 1, idempotency_key: "reply-key-0001",
          }),
        }),
        { store: qStore, resolveSession: async () => null, now: () => new Date(baseTime.getTime() + 120_000) },
      );
      for (const token of [capturedReplyToken!, "wrong-token-0123456789abcdef"]) {
        const res = await signedOut(token);
        expect([res.status, await res.json()]).toMatchObject([401, { error: "signin_required" }]);
      }

      const wrongOwnerRes = await handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            token: capturedReplyToken!,
            action: "reply",
            answer_text: "1,200,000 VND/month",
            expected_dossier_version: 1,
            idempotency_key: "reply-key-0001",
          }),
        }),
        {
          store: qStore,
          resolveSession: sessionOf("other-session"),
          now: () => new Date(baseTime.getTime() + 120_000),
        },
      );
      expect(wrongOwnerRes.status).toBe(404);
      expect(await wrongOwnerRes.json()).toEqual(await wrongTokenRes.json());

      const staleVersionRes = await handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            token: capturedReplyToken!,
            action: "reply",
            answer_text: "1,200,000 VND/month",
            promote: true,
            fact_state: "confirmed",
            fact_value: 1200000,
            expected_dossier_version: 99,
            idempotency_key: "reply-key-0001",
          }),
        }),
        {
          store: qStore,
          resolveSession: sessionOf("owner-session"),
          now: () => new Date(baseTime.getTime() + 120_000),
        },
      );
      expect(staleVersionRes.status).toBe(409);

      // 5. Owner promotes answer -> supersedes unknown with confirmed (owner_qa_reply), bumps version, inserts FAQ, notifies BOTH askers!
      const currentFactId = qStore.facts.find((f) => f.field_key === "management_fee_vnd")!.id;
      const promote = (extra: Record<string, unknown>) => handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: { "Content-Type": "application/json", Origin: "http://127.0.0.1:3110" },
          body: JSON.stringify({
            token: capturedReplyToken!,
            action: "reply",
            answer_text: "Phí quản lý là 1.200.000 đ/tháng.",
            promote: true,
            fact_state: "confirmed",
            fact_value: 1200000,
            expected_dossier_version: 1,
            expected_fact_id: currentFactId,
            idempotency_key: "reply-key-0001",
            ...extra,
          }),
        }),
        {
          store: qStore,
          resolveSession: sessionOf("owner-session"),
          now: () => new Date(baseTime.getTime() + 180_000),
        },
      );
      expect((await promote({ expected_fact_id: null })).status).toBe(409);
      const previewRes = await promote({});
      const preview = (await previewRes.json()) as { action: string; confirmation: string };
      expect([previewRes.status, preview.action]).toEqual([200, "preview"]);
      expect(qStore.dossiers).toHaveLength(1);
      const promoteRes = await promote({ confirmation: preview.confirmation });
      expect(promoteRes.status).toBe(200);
      const promoteBody = (await promoteRes.json()) as Record<string, unknown>;
      expect(promoteBody.action).toBe("published");
      expect(promoteBody.dossier_version).toBe(2);
      expect(promoteBody.notified_askers_count).toBe(2);

      // Verify fact history: old `unknown` superseded, new `confirmed` with `owner_qa_reply`
      const mgmtFacts = qStore.facts.filter(
        (f) => f.field_key === "management_fee_vnd",
      );
      expect(mgmtFacts).toHaveLength(2);
      expect(mgmtFacts[0].state).toBe("unknown");
      expect(mgmtFacts[0].superseded_at).not.toBeNull();
      expect(mgmtFacts[1].state).toBe("confirmed");
      expect(mgmtFacts[1].provenance).toBe("owner_qa_reply");
      expect(mgmtFacts[1].value).toBe(1200000);
      expect(mgmtFacts[1].superseded_at).toBeNull();

      // Verify dossier rebuilt cleanly and Tier-0 matcher now confirms management_fee_vnd!
      expect(qStore.dossiers).toHaveLength(2);
      expect(qStore.dossiers[1].version).toBe(2);
      expect(qStore.faqs).toHaveLength(1);
      const afterMatch = matchQuickQuestion(
        qStore.listings[0].dossier,
        "How much is the monthly management fee?",
        { locale: "en" },
      );
      expect(afterMatch.kind).toBe("single_field");
      expect(afterMatch.escalatable).toBe(false);
      expect(afterMatch.answer_text).toContain("1,200,000 VND/month");

      // Both askers received outbox rows
      const askerOutboxRows = outbox.rows.filter(
        (r) => r.template === "asker_answer",
      );
      expect(askerOutboxRows).toHaveLength(2);
      expect(askerOutboxRows.map((r) => r.recipient_address).sort()).toEqual([
        "asker1@example.com",
        "asker2@example.com",
      ]);

      // A used link is refused
      const replayRes = await handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            token: capturedReplyToken!,
            action: "reply",
            answer_text: "Another reply",
            expected_dossier_version: 2,
            idempotency_key: "reply-key-0001",
          }),
        }),
        { store: qStore, resolveSession: sessionOf("owner-session") },
      );
      expect(replayRes.status).toBe(404);

      // 6. Dismissal allows a brand-new equivalent question to arrive afterwards!
      let petToken1: string | null = null;
      const petAsk1 = await handleQuestionsPost(
        new Request("http://127.0.0.1:3110/api/questions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            slug: "zr3-1615",
            question_text: "Are pets allowed?",
            locale: "en",
            visitor_id: "33333333-3333-4333-8333-333333333333",
            turnstile_token: "valid-turnstile-token",
          }),
        }),
        {
          store: qStore,
          turnstileVerifier: acceptTurnstile,
          rateLimitExecutor: rl,
          rateLimitSecret: TEST_RL_SECRET,
          now: () => new Date(baseTime.getTime() + 240_000),
          onQuestionCreated: ({ rawReplyToken }) => {
            petToken1 = rawReplyToken;
          },
        },
      );
      expect(petAsk1.status).toBe(200);
      const petAsk1Body = (await petAsk1.json()) as { question_id: string };

      const dismissRes = await handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            token: petToken1!,
            action: "dismiss",
            expected_dossier_version: 2,
            idempotency_key: "reply-key-0001",
          }),
        }),
        {
          store: qStore,
          resolveSession: sessionOf("owner-session"),
          now: () => new Date(baseTime.getTime() + 300_000),
        },
      );
      expect(dismissRes.status).toBe(200);

      // New equivalent question after dismissal creates a fresh question row!
      const petAsk2 = await handleQuestionsPost(
        new Request("http://127.0.0.1:3110/api/questions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            slug: "zr3-1615",
            question_text: "Có cho nuôi thú cưng không?",
            locale: "vi",
            visitor_id: "44444444-4444-4444-8444-444444444444",
            turnstile_token: "valid-turnstile-token",
          }),
        }),
        {
          store: qStore,
          turnstileVerifier: acceptTurnstile,
          rateLimitExecutor: rl,
          rateLimitSecret: TEST_RL_SECRET,
          now: () => new Date(baseTime.getTime() + 360_000),
        },
      );
      expect(petAsk2.status).toBe(200);
      const petAsk2Body = (await petAsk2.json()) as { question_id: string };
      expect(petAsk2Body.question_id).not.toBe(petAsk1Body.question_id);
      expect(qStore.questions.filter((q) => q.field_key === "pet_policy")).toHaveLength(2);
    });

    it("supports inert GET reply token lookup and private reply without mutating public facts or dossier version", async () => {
      const outbox = createInMemoryOutboxStore();
      const tokenStore = createInMemoryReplyTokenStore();
      const qStore = createInMemoryQuestionStore({
        listings: [
          {
            id: LISTING_ID,
            slug: "zr3-1615",
            title: "Zurich 3 · 1615",
            ownerAccountId: OWNER_ID,
            status: "published",
            dossierVersion: 1,
            dossier: cloneZr3Dossier(),
          },
        ],
        outbox,
        tokenStore,
        sessions: SESSIONS,
      });

      let rawToken = "";
      const now = new Date("2026-12-21T11:00:00.000Z");
      await handleQuestionsPost(
        new Request("http://127.0.0.1:3110/api/questions", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            slug: "zr3-1615",
            question_text: "Buổi tối khu này có bị ồn không?",
            locale: "vi",
            visitor_id: "55555555-5555-4555-8555-555555555555",
            notify_email: "quiet-asker@example.com",
            notify_opt_in: true,
            turnstile_token: "valid-turnstile-token",
          }),
        }),
        {
          store: qStore,
          turnstileVerifier: acceptTurnstile,
          rateLimitExecutor: createInMemoryRateLimitExecutor(),
          rateLimitSecret: TEST_RL_SECRET,
          now: () => now,
          onQuestionCreated: ({ rawReplyToken }) => {
            rawToken = rawReplyToken;
          },
        },
      );

      // Inert GET lookup succeeds with valid token and rejects wrong token
      const validView = await qStore.getReplyView("owner-session", rawToken, now);
      expect(validView).toMatchObject({ askerCount: 1, dossierVersion: 1 });
      expect(await qStore.getReplyView("owner-session", "not-a-valid-token-1234", now)).toBeNull();
      expect(await qStore.getReplyView("other-session", rawToken, now)).toBeNull();

      // Private reply (promote: false) leaves dossier_version at 1 and notifies asker
      const privateRes = await handleQuestionReplyPost(
        new Request("http://127.0.0.1:3110/api/questions/reply", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: "http://127.0.0.1:3110",
          },
          body: JSON.stringify({
            token: rawToken,
            action: "reply",
            answer_text: "Tầng 16 khá yên tĩnh vào buổi tối.",
            promote: false,
            expected_dossier_version: 1,
            idempotency_key: "reply-key-0001",
          }),
        }),
        {
          store: qStore,
          resolveSession: sessionOf("owner-session"),
          now: () => new Date(now.getTime() + 60_000),
        },
      );
      expect(privateRes.status).toBe(200);
      const privateBody = (await privateRes.json()) as Record<string, unknown>;
      expect(privateBody.action).toBe("answered");
      expect(privateBody.dossier_version).toBe(1);
      expect(privateBody.notified_askers_count).toBe(1);
      expect(qStore.dossiers).toHaveLength(1);
      expect(qStore.faqs).toHaveLength(0);
    });
  });

  describe("NotifyPort (Atum -> Email), Locked Templates & Outbox Worker (/api/cron/outbox)", () => {
    it("attempts Atum first (Day-1 not_configured), falls back to Resend email stub with escaped locked templates", async () => {
      const outbox = createInMemoryOutboxStore();
      const sentEmails: MailMessage[] = [];
      const mailPort = createResendMailAdapter({ apiKey: "", stubSink: sentEmails });
      const notifyPort = createNotifyPort({
        store: outbox,
        channels: [
          createAtumChannelAdapter({ botToken: "" }),
          createEmailChannelAdapter(mailPort),
        ],
      });

      const dispatchRes = await notifyPort.dispatch({
        outboxId: "outbox-1",
        dedupeKey: "owner_question:q1",
        template: "owner_first_question",
        locale: "en",
        recipientAccountId: OWNER_ID,
        recipientEmail: "owner@example.com",
        recipientAtumChatId: null,
        vars: {
          title: "Zurich 3 · 1615",
          question: "<script>alert(1)</script> Management fee?",
        },
        ctaUrl: "https://mirasa.atumplatform.com/reply/tok123",
      });

      expect(dispatchRes.ok).toBe(true);
      if (dispatchRes.ok) {
        expect(dispatchRes.channel).toBe("email");
        expect(dispatchRes.attemptedChannels).toEqual(["atum", "email"]);
      }
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0].subject).toBe(
        "[Mirasa] Visitor question about Zurich 3 · 1615",
      );
      expect(sentEmails[0].html).not.toContain("<script>");
      expect(sentEmails[0].html).toContain("&lt;script&gt;");

      // Also verify locked Vietnamese email template rendering
      const viRendered = renderEmailTemplate({
        template: "owner_new_lead",
        locale: "vi",
        vars: { title: "Zurich 3 · 1615" },
      });
      expect(viRendered.subject).toBe(
        "[Mirasa] Có khách quan tâm căn hộ Zurich 3 · 1615",
      );

      // Verify Phase 3 Atum priority: when Atum is configured and linked, it delivers first without calling email
      const atumSent: Array<{ chatId: number; idempotencyKey: string }> = [];
      const emailWhenAtumSent: MailMessage[] = [];
      const atumFirstPort = createNotifyPort({
        store: outbox,
        channels: [
          createAtumChannelAdapter({
            botToken: "atum-phase3-bot-token",
            clientFactory: () => ({
              getCapabilities: async () => ({ status: "accepted", value: [] }),
              sendMessage: async (chatId, _msg, idempotencyKey) => {
                atumSent.push({ chatId, idempotencyKey });
                return { status: "accepted", value: { messageId: 42 } };
              },
              sendPhoto: async () => ({ status: "accepted", value: { messageId: 43 } }),
              setChatChips: async () => ({
                status: "accepted",
                value: { revision: 1, unchanged: false },
              }),
              startTyping: () => ({ stop: async () => undefined }),
            }),
          }),
          createEmailChannelAdapter(
            createResendMailAdapter({ apiKey: "", stubSink: emailWhenAtumSent }),
          ),
        ],
      });

      const atumRes = await atumFirstPort.dispatch({
        outboxId: "outbox-atum-1",
        dedupeKey: "owner_new_lead:lead-atum-1",
        template: "owner_new_lead",
        locale: "en",
        recipientAccountId: OWNER_ID,
        recipientEmail: "owner@example.com",
        recipientAtumChatId: 9001,
        vars: { title: "Zurich 3 · 1615" },
      });
      expect(atumRes.ok).toBe(true);
      if (atumRes.ok) {
        expect(atumRes.channel).toBe("atum");
        expect(atumRes.attemptedChannels).toEqual(["atum"]);
      }
      expect(atumSent).toHaveLength(1);
      expect(emailWhenAtumSent).toHaveLength(0);
    });

    it("handles worker crash, lease expiry re-claim, claim_id fence, and retry-to-dead idempotently", async () => {
      const outbox = createInMemoryOutboxStore();
      const sentEmails: MailMessage[] = [];
      const mailPort = createResendMailAdapter({ apiKey: "", stubSink: sentEmails });
      const notifyPort = createNotifyPort({
        store: outbox,
        channels: [
          createAtumChannelAdapter({ botToken: "" }),
          createEmailChannelAdapter(mailPort),
        ],
      });

      const resolver: NotificationContextResolver = {
        async resolve(row) {
          return {
            ok: true,
            context: {
              outboxId: row.id,
              dedupeKey: row.dedupe_key,
              template: row.template,
              locale: "en",
              recipientAccountId: row.recipient_account_id,
              recipientEmail: row.recipient_address ?? "owner@example.com",
              recipientAtumChatId: null,
              vars: { title: "Zurich 3 · 1615" },
            },
          };
        },
      };

      const t0 = new Date("2026-12-21T12:00:00.000Z");
      await outbox.enqueue({
        recipientAccountId: OWNER_ID,
        template: "owner_new_lead",
        payload: { listing_id: LISTING_ID, lead_id: "lead-1" },
        dedupeKey: "owner_new_lead:lead-1",
        nextAttemptAt: t0,
      });

      // Simulate Worker A claiming the row and crashing before completion
      const crashedClaim = await outbox.claimDue({
        limit: 10,
        claimId: "claim-worker-a",
        leaseUntil: new Date(t0.getTime() + 60_000),
        now: t0,
      });
      expect(crashedClaim).toHaveLength(1);
      expect(outbox.rows[0].status).toBe("sending");

      // Before lease expires (t0 + 30s), Worker B sees nothing due
      const midRun = await processOutboxBatch({
        store: outbox,
        notifyPort,
        resolver,
        now: () => new Date(t0.getTime() + 30_000),
      });
      expect(midRun.claimed).toBe(0);

      // After lease expires (t0 + 61s), Worker B reclaims and delivers cleanly
      const recoveryRun = await processOutboxBatch({
        store: outbox,
        notifyPort,
        resolver,
        claimId: "claim-worker-b",
        now: () => new Date(t0.getTime() + 61_000),
      });
      expect(recoveryRun).toMatchObject({ claimed: 1, sent: 1, failed: 0, dead: 0 });
      expect(outbox.rows[0].status).toBe("sent");
      expect(outbox.rows[0].attempts).toBe(2);
      expect(sentEmails).toHaveLength(1);
      expect(sentEmails[0].idempotencyKey).toBe("owner_new_lead:lead-1");

      // Zombie Worker A cannot overwrite completion with its stale claim_id!
      const staleMark = await outbox.markFailed({
        id: outbox.rows[0].id,
        claimId: "claim-worker-a",
        error: "stale_crash",
        nextAttemptAt: new Date(t0.getTime() + 120_000),
        dead: false,
      });
      expect(staleMark).toBe(false);
      expect(outbox.rows[0].status).toBe("sent");

      // Failing provider transitions row to `dead` after maxAttempts
      const failingMail = createResendMailAdapter({
        apiKey: "re_test_key",
        sendImpl: async () => ({ error: { message: "upstream_502" } }),
      });
      const failingNotify = createNotifyPort({
        store: outbox,
        channels: [
          createAtumChannelAdapter({ botToken: "" }),
          createEmailChannelAdapter(failingMail),
        ],
      });
      await outbox.enqueue({
        recipientAccountId: OWNER_ID,
        template: "owner_new_lead",
        payload: { listing_id: LISTING_ID, lead_id: "lead-dead" },
        dedupeKey: "owner_new_lead:lead-dead",
        nextAttemptAt: t0,
      });

      let cursorMs = t0.getTime();
      for (let attempt = 1; attempt <= 8; attempt += 1) {
        const res = await processOutboxBatch({
          store: outbox,
          notifyPort: failingNotify,
          resolver,
          maxAttempts: 8,
          now: () => new Date(cursorMs),
        });
        if (attempt < 8) {
          expect(res.failed).toBe(1);
          expect(res.dead).toBe(0);
          cursorMs += 4000 * 1000;
        } else {
          expect(res.dead).toBe(1);
        }
      }
      expect(outbox.findByDedupeKey("owner_new_lead:lead-dead")?.status).toBe("dead");
    });

    it("POST /api/cron/outbox rejects missing/invalid cron secret and processes batch when authorized", async () => {
      const outbox = createInMemoryOutboxStore();
      const sentEmails: MailMessage[] = [];
      const mailPort = createResendMailAdapter({ apiKey: "", stubSink: sentEmails });
      const notifyPort = createNotifyPort({
        store: outbox,
        channels: [
          createAtumChannelAdapter({ botToken: "" }),
          createEmailChannelAdapter(mailPort),
        ],
      });
      const resolver: NotificationContextResolver = {
        async resolve(row) {
          return {
            ok: true,
            context: {
              outboxId: row.id,
              dedupeKey: row.dedupe_key,
              template: row.template,
              locale: "vi",
              recipientAccountId: row.recipient_account_id,
              recipientEmail: "owner@example.com",
              recipientAtumChatId: null,
              vars: { title: "Zurich 3 · 1615" },
            },
          };
        },
      };

      // Missing cron secret -> 401
      const unauthRes = await handleOutboxCronPost(
        new Request("http://127.0.0.1:3110/api/cron/outbox", { method: "POST" }),
        { store: outbox, notifyPort, resolver },
      );
      expect(unauthRes.status).toBe(401);

      // Wrong cron secret -> 401
      const wrongRes = await handleOutboxCronPost(
        new Request("http://127.0.0.1:3110/api/cron/outbox", {
          method: "POST",
          headers: { Authorization: "Bearer wrong-secret" },
        }),
        { store: outbox, notifyPort, resolver },
      );
      expect(wrongRes.status).toBe(401);

      // Valid cron secret -> 200 and dispatches due outbox row
      await outbox.enqueue({
        recipientAccountId: OWNER_ID,
        template: "owner_new_lead",
        payload: { listing_id: LISTING_ID, lead_id: "lead-cron-1" },
        dedupeKey: "owner_new_lead:lead-cron-1",
      });

      const okRes = await handleOutboxCronPost(
        new Request("http://127.0.0.1:3110/api/cron/outbox", {
          method: "POST",
          headers: { "X-Mirasa-Cron-Secret": TEST_CRON_SECRET },
        }),
        { store: outbox, notifyPort, resolver },
      );
      expect(okRes.status).toBe(200);
      const okBody = (await okRes.json()) as Record<string, unknown>;
      expect(okBody).toMatchObject({ ok: true, claimed: 1, sent: 1 });
      expect(sentEmails).toHaveLength(1);
    });
  });
});
