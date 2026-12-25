/** What the first look at the released site turned up (25 December 2026). */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import zr3Raw from "../../contracts/fixtures/zr3-1615.listing.json";
import { cardToAnswer, joinCaveats } from "@/lib/listings/client-api";
import { DEFAULT_PROJECTION_CONFIG } from "@/lib/listings/config";
import { getCopy } from "@/lib/listings/copy";
import { toPublicListing } from "@/lib/listings/loader";
import { buildPageModel } from "@/lib/listings/page-model";
import { buildQuickChips } from "@/lib/listings/quick";
import { buildListingView } from "@/lib/listings/view-model";
import { matchQuickQuestion } from "@/lib/mira/quick-match";
import type { ListingDossierV1 } from "@/lib/mira/types";
import { renderMiraTokens } from "@/lib/turn/renderer";

const raw = zr3Raw as unknown as ListingDossierV1;
const sale = { ...structuredClone(raw), property_type: "Residential" } as ListingDossierV1;
const LOCALES = ["vi", "en"] as const;

describe("after the release", () => {
  it.each(LOCALES)("Mira names the price for this kind of listing (%s)", (locale) => {
    const L = getCopy(locale).listing;
    const ask = (d: ListingDossierV1) => {
      const card = matchQuickQuestion(d, locale === "vi" ? "Giá thuê bao nhiêu?" : "How much is the monthly rent?", { locale }).cards[0]!;
      return card.kind === "fact.card" ? card.label : null;
    };
    expect(ask(raw)).toBe(L.rent_price_label);
    expect(ask(sale)).toBe(L.sale_price_label);
    const listing = toPublicListing(raw.slug, { dossier: raw, unitPrecision: null }, "fixture")!;
    expect(buildQuickChips(listing.dossier, locale)[0]!.answers[0]!.text.startsWith(`${L.rent_price_label}: `)).toBe(true);
  });

  it("says the fee note once, and never loses that fees come on top", () => {
    const quick = matchQuickQuestion(raw, "Giá thuê bao nhiêu?", { locale: "vi" });
    const card = quick.cards[0]!;
    const note = cardToAnswer(card, getCopy("vi").mira.responses, "vi")!.note!;
    expect(note.match(/Chưa bao gồm/g)).toHaveLength(1);
    expect(note).toContain("ban quản lý");
    expect(quick.answer_text.match(/Chưa bao gồm/g)).toHaveLength(1);
    expect(joinCaveats(["Taxes and fees not included", "The renter deals with building management."])).toBe(
      "Taxes and fees not included. The renter deals with building management.",
    );
    expect(joinCaveats(["Chưa bao gồm thuế và phí"])).toBe("Chưa bao gồm thuế và phí");
  });

  it("signed-in free-text Mira never repeats the fee-exclusion note twice, yet preserves it when needed", () => {
    // 1. Single list_price token (VI + EN): owner note already states taxes/fees excluded -> said once
    const viPrice = renderMiraTokens("Giá thuê căn hộ là {{fact:list_price}}.", raw, "vi");
    expect(viPrice.ok).toBe(true);
    expect(viPrice.text.match(/Chưa bao gồm/g)).toHaveLength(1);
    expect(viPrice.text).toContain("ban quản lý tòa nhà");

    const enPrice = renderMiraTokens("Monthly rent is {{fact:list_price}}.", raw, "en");
    expect(enPrice.ok).toBe(true);
    expect(enPrice.text).not.toContain("Taxes and fees not included");
    expect(enPrice.text).toContain("Not inclusive of any taxes or fees.");
    expect(enPrice.text).toContain("building management");

    // 2. Move-in total calc token: fee note said once
    const viCalc = renderMiraTokens("Tổng dự kiến lúc nhận nhà là {{calc:move_in_total}}.", raw, "vi");
    expect(viCalc.ok).toBe(true);
    expect(viCalc.text.match(/Chưa bao gồm/g)).toHaveLength(1);

    // 3. Compound draft naming both list_price and taxes_and_fees_included: no duplicate fee note
    const compound = renderMiraTokens(
      "Giá thuê là {{fact:list_price}}. Lưu ý: {{fact:taxes_and_fees_included}}.",
      raw,
      "vi",
    );
    expect(compound.ok).toBe(true);
    expect(compound.text.match(/Chưa bao gồm/g)).toHaveLength(1);
    expect(compound.text.match(/ban quản lý tòa nhà/g)).toHaveLength(1);

    // 4. Listing whose owner note does NOT repeat taxes/fees -> warning badge MUST stay
    const distinctNoteDossier = structuredClone(raw);
    distinctNoteDossier.fields.fee_responsibility_note = {
      state: "confirmed",
      value: {
        vi: "Người thuê làm việc trực tiếp với ban quản lý tòa nhà.",
        en: "The renter deals directly with building management.",
      },
      provenance: "owner_intake",
      display: {
        vi: "Người thuê làm việc trực tiếp với ban quản lý tòa nhà.",
        en: "The renter deals directly with building management.",
      },
    };
    const viNeedsBadge = renderMiraTokens("Giá thuê là {{fact:list_price}}.", distinctNoteDossier, "vi");
    expect(viNeedsBadge.ok).toBe(true);
    expect(viNeedsBadge.text).toContain("Chưa bao gồm thuế và phí.");
    expect(viNeedsBadge.text).toContain("ban quản lý tòa nhà");

    const enNeedsBadge = renderMiraTokens("Rent is {{fact:list_price}}.", distinctNoteDossier, "en");
    expect(enNeedsBadge.ok).toBe(true);
    expect(enNeedsBadge.text).toContain("Taxes and fees not included.");
    expect(enNeedsBadge.text).toContain("building management");

    // 5. Listing with no fee_responsibility_note -> warning badge MUST stay
    const noOwnerNoteDossier = structuredClone(raw);
    delete noOwnerNoteDossier.fields.fee_responsibility_note;
    const viOnlyBadge = renderMiraTokens("Giá thuê là {{fact:list_price}}.", noOwnerNoteDossier, "vi");
    expect(viOnlyBadge.ok).toBe(true);
    expect(viOnlyBadge.text).toContain("Chưa bao gồm thuế và phí");
  });

  it("keeps the exclusion when an owner only mentions taxes and fees", () => {
    const listing = structuredClone(raw);
    const display = { en: "Contact management for taxes and fees.", vi: "Hỏi ban quản lý về thuế và phí." };
    listing.fields.fee_responsibility_note = {
      state: "confirmed", provenance: "owner_intake", value: display, display,
    };
    const answer = renderMiraTokens("{{fact:list_price}}", listing, "en");
    expect(answer.text).toContain("Taxes and fees not included. Contact management");
    expect(matchQuickQuestion(listing, "How much is the monthly rent?", { locale: "en" }).answer_text)
      .toContain("Taxes and fees not included. Contact management");
    expect(joinCaveats(["Chưa bao gồm thuế và phí", "Giá bao gồm thuế và phí gửi xe."]))
      .toContain("Chưa bao gồm thuế và phí.");
    expect(joinCaveats(["2", "2 parking spaces available."])).toBe("2. 2 parking spaces available.");
  });

  it.each(["floor_band", "hidden"] as const)("does not make a headline of a floor the owner keeps back (%s)", (precision) => {
    const d = toPublicListing(raw.slug, { dossier: structuredClone(raw), unitPrecision: precision }, "fixture")!.dossier;
    const page = buildPageModel(d, buildListingView(d, "vi", { ...DEFAULT_PROJECTION_CONFIG, toursOrigin: DEFAULT_PROJECTION_CONFIG.assetBase }));
    expect(page.keyFacts.map((f) => f.value)).not.toContain(getCopy("vi").listing.price_panel.not_shown_publicly);
  });

  it("leaves the server's link to its packages alone", () => {
    const script = readFileSync(new URL("../../infra/asus/deploy.sh", import.meta.url), "utf8");
    expect(script).toContain("--filter='P node_modules'");
    expect(script).not.toContain("--exclude='node_modules/'");
  });
});
