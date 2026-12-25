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
    const card = matchQuickQuestion(raw, "Giá thuê bao nhiêu?", { locale: "vi" }).cards[0]!;
    const note = cardToAnswer(card, getCopy("vi").mira.responses, "vi")!.note!;
    expect(note.match(/Chưa bao gồm/g)).toHaveLength(1);
    expect(note).toContain("ban quản lý");
    expect(joinCaveats(["Taxes and fees not included", "The renter deals with building management."])).toBe(
      "Taxes and fees not included. The renter deals with building management.",
    );
    expect(joinCaveats(["Chưa bao gồm thuế và phí"])).toBe("Chưa bao gồm thuế và phí");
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
