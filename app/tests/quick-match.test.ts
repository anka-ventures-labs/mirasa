import { afterEach, describe, expect, it, vi } from "vitest";
import brokerFixtureJson from "../../contracts/fixtures/broker-floor-band.listing.json";
import quickQuestionsJson from "../../contracts/fixtures/quick-questions.json";
import zr3FixtureJson from "../../contracts/fixtures/zr3-1615.listing.json";
import { handleMiraQuickPost } from "@/lib/mira/quick-handler";
import { matchQuickQuestion } from "@/lib/mira/quick-match";
import type { ListingDossierV1, Locale } from "@/lib/mira/types";
import { createInMemoryRateLimitExecutor } from "@/lib/ratelimit";

const zr3Dossier = zr3FixtureJson as unknown as ListingDossierV1;
const brokerDossier = brokerFixtureJson as unknown as ListingDossierV1;

interface QuickQuestionFixtureCase {
  id: string;
  locale: Locale;
  text: string;
  expected_field_keys: string[];
  expected_kind: "single_field" | "unknown_registry" | "compound" | "out_of_registry";
  should_escalate_on_zr3: boolean;
}

const fixtureCases = quickQuestionsJson.cases as QuickQuestionFixtureCase[];

describe("Tier-0 Zero-LLM Deterministic Quick Matcher (§4.8, §8.2 Slice A5)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("loads all 48 bilingual VI/EN fixture cases and makes ZERO external/LLM calls", () => {
    expect(fixtureCases).toHaveLength(48);

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(() => {
      throw new Error("Tier-0 matcher must never make network or LLM calls!");
    });

    for (const tc of fixtureCases) {
      const result = matchQuickQuestion(zr3Dossier, tc.text, {
        locale: tc.locale,
      });

      expect(result.zero_llm, `${tc.id}: zero_llm`).toBe(true);
      expect(result.field_keys, `${tc.id}: field_keys`).toEqual(
        tc.expected_field_keys,
      );
      expect(result.kind, `${tc.id}: kind`).toBe(tc.expected_kind);
      expect(result.escalatable, `${tc.id}: escalatable`).toBe(
        tc.should_escalate_on_zr3,
      );
      expect(result.answer_text.length, `${tc.id}: answer_text`).toBeGreaterThan(
        0,
      );
    }

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("renders excluded taxes_and_fees_included with explicit building-management caveat", () => {
    const enRes = matchQuickQuestion(
      zr3Dossier,
      "Are taxes and fees included?",
      { locale: "en" },
    );
    expect(enRes.kind).toBe("single_field");
    expect(enRes.escalatable).toBe(false);
    expect(enRes.cards).toHaveLength(1);
    const enCard = enRes.cards[0];
    expect(enCard.kind).toBe("fact.card");
    if (enCard.kind === "fact.card") {
      expect(enCard.state).toBe("excluded");
      expect(enCard.caveats.join(" ")).toContain("building management");
    }
    expect(enRes.answer_text).toContain("building management");

    const viRes = matchQuickQuestion(
      zr3Dossier,
      "Giá này đã gồm thuế và phí chưa?",
      { locale: "vi" },
    );
    expect(viRes.escalatable).toBe(false);
    expect(viRes.answer_text).toContain("ban quản lý tòa nhà");
  });

  it("attaches fee caveat chain to list_price and move_in_total, and dimension caveat to living_area", () => {
    const rentRes = matchQuickQuestion(zr3Dossier, "How much is the monthly rent?", {
      locale: "en",
    });
    const rentCard = rentRes.cards[0];
    expect(rentCard.kind).toBe("fact.card");
    if (rentCard.kind === "fact.card") {
      expect(rentCard.display).toBe("15,000,000 VND/month");
      expect(rentCard.caveats.join(" ")).toContain("Taxes and fees not included");
      expect(rentCard.caveats.join(" ")).toContain("building management");
    }

    const calcRes = matchQuickQuestion(zr3Dossier, "Move-in subtotal?", {
      locale: "en",
    });
    expect(calcRes.kind).toBe("calc");
    expect(calcRes.escalatable).toBe(false);
    const calcCard = calcRes.cards[0];
    expect(calcCard.kind).toBe("calc.card");
    if (calcCard.kind === "calc.card") {
      expect(calcCard.value).toBe(60000000);
      expect(calcCard.caveats.join(" ")).toContain("building management");
    }

    const areaRes = matchQuickQuestion(zr3Dossier, "Diện tích bao nhiêu m2?", {
      locale: "vi",
    });
    const areaCard = areaRes.cards[0];
    expect(areaCard.kind).toBe("fact.card");
    if (areaCard.kind === "fact.card") {
      expect(areaCard.caveats.join(" ")).toContain("ước lượng");
    }
  });

  it("handles compound mixed questions by answering confirmed fields and flagging unknown fields separately", () => {
    const res = matchQuickQuestion(
      zr3Dossier,
      "How many bedrooms are there and are pets allowed?",
      { locale: "en" },
    );

    expect(res.kind).toBe("compound");
    expect(res.field_keys).toEqual(["bedrooms_total", "pet_policy"]);
    expect(res.answered_field_keys).toEqual(["bedrooms_total"]);
    expect(res.unknown_field_keys).toEqual(["pet_policy"]);
    expect(res.escalatable).toBe(true);
    expect(res.effects).toContainEqual({
      kind: "question.offer",
      field_keys: ["pet_policy"],
    });
  });

  it("handles withheld unit_number on floor_band listings without leaking private details", () => {
    const res = matchQuickQuestion(
      brokerDossier,
      "What is the exact unit number?",
      { locale: "en" },
    );

    expect(res.kind).toBe("single_field");
    expect(res.field_keys).toEqual(["unit_number"]);
    expect(res.withheld_field_keys).toEqual(["unit_number"]);
    expect(res.offer_contact).toBe(true);
    expect(res.escalatable).toBe(false);
    expect(res.effects).toContainEqual({
      kind: "lead.form",
      intent: "question",
    });
    expect(res.answer_text).toContain("isn't shown publicly");
  });

  it("resolves room jump and photo open commands deterministically", () => {
    const jumpRes = matchQuickQuestion(zr3Dossier, "Xem khu bếp", { locale: "vi" });
    expect(jumpRes.kind).toBe("tour_command");
    expect(jumpRes.escalatable).toBe(false);
    expect(jumpRes.effects).toEqual([
      {
        kind: "tour.command",
        cmd: "jump",
        view_id: "kitchen",
        label: "Khu bếp",
      },
    ]);

    const photoRes = matchQuickQuestion(zr3Dossier, "Open master bedroom photo", {
      locale: "en",
    });
    expect(photoRes.kind).toBe("tour_command");
    expect(photoRes.effects[0]).toMatchObject({
      kind: "tour.command",
      cmd: "open_photo",
      view_id: "master",
    });
  });

  it("POST /api/mira/quick validates payload, enforces mira_quick rate limit, and serves public dossier", async () => {
    const rlExecutor = createInMemoryRateLimitExecutor();
    const loader = async (slug: string) =>
      slug === "zr3-1615" ? zr3Dossier : null;
    const rlSecret = "test-quick-rate-limit-secret-0123456789";

    // Invalid payload -> 400
    const badReq = new Request("http://127.0.0.1:3110/api/mira/quick", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "zr3-1615", text: "", extra: true }),
    });
    const badRes = await handleMiraQuickPost(badReq, {
      loadDossierBySlug: loader,
      rateLimitExecutor: rlExecutor,
      rateLimitSecret: rlSecret,
    });
    expect(badRes.status).toBe(400);

    // Missing listing -> 404
    const notFoundReq = new Request("http://127.0.0.1:3110/api/mira/quick", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: "missing-unit-1", text: "Monthly rent?" }),
    });
    const notFoundRes = await handleMiraQuickPost(notFoundReq, {
      loadDossierBySlug: loader,
      rateLimitExecutor: rlExecutor,
      rateLimitSecret: rlSecret,
    });
    expect(notFoundRes.status).toBe(404);

    // Valid requests succeed up to 30/min, then 429 on 31st
    for (let i = 0; i < 30; i += 1) {
      const req = new Request("http://127.0.0.1:3110/api/mira/quick", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.10",
        },
        body: JSON.stringify({
          slug: "zr3-1615",
          text: "Giá thuê bao nhiêu?",
          locale: "vi",
        }),
      });
      const res = await handleMiraQuickPost(req, {
        loadDossierBySlug: loader,
        rateLimitExecutor: rlExecutor,
        rateLimitSecret: rlSecret,
      });
      expect(res.status).toBe(200);
      if (i === 0) {
        const body = (await res.json()) as Record<string, unknown>;
        expect(body.ok).toBe(true);
        expect(body.zero_llm).toBe(true);
        expect(body.field_keys).toEqual(["list_price"]);
      }
    }

    const limitedReq = new Request("http://127.0.0.1:3110/api/mira/quick", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-forwarded-for": "203.0.113.10",
      },
      body: JSON.stringify({
        slug: "zr3-1615",
        text: "Giá thuê bao nhiêu?",
        locale: "vi",
      }),
    });
    const limitedRes = await handleMiraQuickPost(limitedReq, {
      loadDossierBySlug: loader,
      rateLimitExecutor: rlExecutor,
      rateLimitSecret: rlSecret,
    });
    expect(limitedRes.status).toBe(429);
  });
});
