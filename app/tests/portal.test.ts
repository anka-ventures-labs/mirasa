/**
 * The listings portal: search over the catalogue, text written from facts, what may be called
 * 3D, and Mira as a chat window on the page.
 */
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import brokerRaw from "../../contracts/fixtures/broker-floor-band.listing.json";
import zr3Raw from "../../contracts/fixtures/zr3-1615.listing.json";
import HomePage from "@/app/page";
import { ListingCard } from "@/components/home/ListingCard";
import { proofExchanges } from "@/components/landing/MiraProof";
import { MiraChatBox } from "@/components/tour/MiraChatBox";
import { MiraRoot } from "@/components/tour/MiraContext";
import { TourStage, TourSupplyCta } from "@/components/tour/TourStage";
import { DEFAULT_PROJECTION_CONFIG } from "@/lib/listings/config";
import { getCopy } from "@/lib/listings/copy";
import { describeListing, listingHeadline } from "@/lib/listings/describe";
import { fixtureListingSource, loadCatalog, toPublicListing, type ListingSource } from "@/lib/listings/loader";
import { buildPageModel } from "@/lib/listings/page-model";
import { buildQuickChips } from "@/lib/listings/quick";
import type { ListingV1, Locale } from "@/lib/listings/schema";
import { isFiltered, parseSearch, searchListings, searchOptions, searchParams } from "@/lib/listings/search";
import { listingCode } from "@/lib/listings/slug";
import { buildListingView } from "@/lib/listings/view-model";

(globalThis as unknown as { React: typeof React }).React = React;

const cfg = { ...DEFAULT_PROJECTION_CONFIG, toursOrigin: DEFAULT_PROJECTION_CONFIG.assetBase };
const LOCALES = ["vi", "en"] as const;
type Raw = typeof zr3Raw;

function load(raw: unknown, precision?: "exact" | "floor_band" | "hidden"): ListingV1 {
  const slug = (raw as { slug: string }).slug;
  const listing = toPublicListing(slug, { dossier: raw, unitPrecision: precision ?? null }, "fixture");
  if (!listing) throw new Error("fixture rejected");
  return listing.dossier;
}
/** The pilot with some facts changed. */
function home(slug: string, facts: Record<string, unknown> = {}, extra: Partial<Record<keyof Raw, unknown>> = {}): ListingV1 {
  const raw = structuredClone(zr3Raw) as unknown as Record<string, unknown> & { fields: Record<string, Record<string, unknown>> };
  Object.assign(raw, { slug }, extra);
  for (const [k, value] of Object.entries(facts)) raw.fields[k] = value === null ? { state: "unknown" } : { ...raw.fields[k], state: "confirmed", value };
  return load(raw);
}
const pilot = () => load(structuredClone(zr3Raw));
const model = (d: ListingV1, locale: Locale) => {
  const view = buildListingView(d, locale, cfg);
  return { dossier: d, view, page: buildPageModel(d, view) };
};
const find = (all: ListingV1[], sp: Record<string, string>) => searchListings(all, parseSearch(sp)).map((d) => d.slug);

describe("search", () => {
  const all = [
    home("a-home", { list_price: 15_000_000 }),
    home("b-home", { list_price: 14_999_999, bedrooms_total: 4, living_area: 80 }),
    home("c-home", { list_price: null, living_area: null, bedrooms_total: null }),
    home("d-home", { list_price: 4_000_000_000 }, { property_type: "Residential" }),
  ];

  it("shows homes for rent first, and homes for sale on their own tab", () => {
    expect(find(all, {})).toEqual(["a-home", "b-home", "c-home"]);
    expect(find(all, { deal: "sale" })).toEqual(["d-home"]);
    expect(find(all, { deal: "sale", price: "3-5" })).toEqual(["d-home"]);
  });

  it("puts a boundary price in exactly one band, and never matches an unknown fact", () => {
    expect(find(all, { price: "10-15" })).toEqual(["b-home"]);
    expect(find(all, { price: "15-20" })).toEqual(["a-home"]);
    expect(find(all, { area: "80-100" })).toEqual(["b-home"]);
    expect(find(all, { beds: "4+" })).toEqual(["b-home"]);
    expect(find(all, { beds: "2" })).toEqual(["a-home"]);
    const bands = searchOptions("rent", getCopy("vi").portal, {});
    for (const key of ["price", "area", "beds"] as const) {
      expect(bands[key].flatMap((o) => find(all, { [key]: o.value }))).not.toContain("c-home");
    }
  });

  it("finds a place typed without marks, in any word order", () => {
    expect(find(all, { q: "gia lam" })).toHaveLength(3);
    expect(find(all, { q: "Ocean Park, ZURICH" })).toHaveLength(3);
    expect(find(all, { q: "đống đa" })).toEqual([]);
  });

  it("does not let a search probe what the owner withheld", async () => {
    const d = load(structuredClone(zr3Raw), "floor_band");
    for (const q of ["1615", "tang 16", "ch15"]) expect(searchListings([d], parseSearch({ q })), q).toEqual([]);
    const source: ListingSource = { ...fixtureListingSource, listCatalog: async () => [{ slug: zr3Raw.slug, dossier: zr3Raw, unitPrecision: "hidden" }] };
    const hidden = (await loadCatalog(source))!.map((l) => l.dossier);
    expect(searchListings(hidden, parseSearch({ q: "zurich" }))).toEqual([]);
    expect(searchListings(hidden, parseSearch({ q: "ocean park" }))).toEqual([]);
    expect(searchListings(hidden, parseSearch({ q: "gia lam" }))).toHaveLength(1);
    expect(model(hidden[0]!, "vi").page.headline).toBe("Gia Lâm, Hà Nội");
  });

  it("sorts by price with unpriced homes last", () => {
    expect(find(all, { sort: "price_low" })).toEqual(["b-home", "a-home", "c-home"]);
    expect(find(all, { sort: "price_high" })).toEqual(["a-home", "b-home", "c-home"]);
  });

  it("ignores values that are not offered and survives a round trip", () => {
    const junk = parseSearch({ deal: "x", price: "0-999", beds: "9", type: "<script>", sort: "z", q: "y".repeat(500) });
    expect(junk).toMatchObject({ deal: "rent", price: "", beds: "", type: "", sort: "newest" });
    expect(junk.q).toHaveLength(80);
    const s = parseSearch({ deal: "sale", price: "3-5", beds: "4+", tour: "1", sort: "price_low", q: "Gia Lâm" });
    expect(parseSearch(Object.fromEntries(new URLSearchParams(searchParams(s))))).toEqual(s);
    expect(isFiltered(parseSearch({ deal: "sale", sort: "price_low" }))).toBe(false);
  });

  it("tells an unreadable catalogue from an empty one", async () => {
    expect((await loadCatalog(fixtureListingSource))!.length).toBeGreaterThan(0);
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    const down: ListingSource = { ...fixtureListingSource, listCatalog: async () => Promise.reject(new Error("down")) };
    expect(await loadCatalog(down)).toBeNull();
    expect(error).toHaveBeenCalledOnce();
    error.mockRestore();
  });
});

describe("facts as an owner leaves them", () => {
  it("finds and names a place without a display text", () => {
    const d = home("a-home");
    for (const key of ["building_name", "subdivision_name", "district", "city"]) delete (d.fields[key] as { display?: unknown }).display;
    (d.fields.district as { value: unknown }).value = "Gia Lâm";
    expect(find([d], { q: "gia lam" })).toEqual(["a-home"]);
    expect(model(d, "vi").page.description.join(" ")).toContain("Gia Lâm");
    expect(model(d, "en").page.address).toContain("Gia Lâm");
  });

  it("compares areas in square metres and prices in dong", () => {
    const feet = home("feet", { living_area: 750 });
    Object.assign(feet.fields.living_area!, { units: "SquareFeet" });
    expect(find([feet], { area: "100-" })).toEqual([]);
    expect(find([feet], { area: "50-80" })).toEqual(["feet"]);
    const dollars = home("dollars", { list_price: 900 });
    Object.assign(dollars.fields.list_price!, { currency: "USD" });
    expect(find([dollars], { price: "0-10" })).toEqual([]);
    expect(find([dollars, home("dong", { list_price: 15_000_000 })], { sort: "price_low" })).toEqual(["dong", "dollars"]);
  });

  it.each(LOCALES)("calls only a flat a flat (%s)", (locale) => {
    const text = (d: ListingV1) => {
      const { page } = model(d, locale);
      return `${page.headline} ${page.description.join(" ")}`;
    };
    expect(text(pilot())).toMatch(/căn hộ|apartment/i);
    for (const type of ["Townhouse", "SingleFamilyResidence"]) expect(text(home("house", {}, { property_sub_type: type }))).not.toMatch(/căn hộ|flat|apartment/i);
  });
});

describe("copy for visitors", () => {
  it.each(LOCALES)("does not talk about how much Mirasa has to offer (%s)", (locale) => {
    const { portal, landing, site, listing } = getCopy(locale);
    expect(JSON.stringify({ portal, landing, site, listing })).not.toMatch(/mới có (ít|căn)|only a few|few listings|currently has|giai đoạn thử nghiệm|EXIF|metadata/i);
  });

  it.each(LOCALES)("shows an answered and an open question, whatever the owner filled in (%s)", (locale) => {
    const d = pilot();
    d.fields.management_fee_vnd = { state: "excluded", value: null, provenance: "owner_intake" } as never;
    const all = buildQuickChips(d, locale).filter((c) => c.answers[0]?.state !== "unknown");
    expect(proofExchanges(getCopy(locale), all, d).map((e) => e.known)).toEqual([true, false]);
  });

  it.each(LOCALES)("says the owner's fee note once in the facts and never on a card (%s)", (locale) => {
    const { page, view } = model(pilot(), locale);
    expect(view.feeNote?.text).toBeTruthy();
    expect(page.facts.filter((r) => r.note === view.feeNote!.text)).toEqual([]);
    expect(page.description.join(" ")).toContain(view.feeNote!.text!);
    expect(page.summary.join(" ")).not.toContain(view.feeNote!.text!);
  });
});

describe("text written from facts", () => {
  it.each(LOCALES)("never names the unit, and leaves out what is unknown (%s)", (locale) => {
    const { dossier, view } = model(pilot(), locale);
    const text = [listingHeadline(dossier, view), ...describeListing(dossier, view)].join(" ");
    expect(text).toMatch(/Zurich 3, Vinhomes Ocean Park/);
    expect(text).not.toMatch(/1615|CH15|\{|\}|null|undefined/);
    // Unknown in the fixture: no lease term, no pets, no furnishing.
    const P = getCopy(locale).portal;
    for (const t of [P.d_min_term, P.d_pets, P.d_furnishing, P.d_available]) expect(text).not.toContain(t.split("{")[0]!.trim());
  });

  it.each(LOCALES)("keeps the floor back when the owner does (%s)", (locale) => {
    for (const precision of ["floor_band", "hidden"] as const) {
      const { page } = model(load(structuredClone(zr3Raw), precision), locale);
      expect(`${page.headline} ${page.address} ${page.description.join(" ")}`).not.toMatch(/\b16\b|1615/);
    }
  });

  it("drops a sentence that names the floor, and keeps one that does not", () => {
    const say = (vi: string, en: string, floor: unknown = 16) => {
      const raw = structuredClone(zr3Raw) as unknown as { unit_precision: string; fields: Record<string, unknown>; caveats: unknown; faq: unknown[] };
      raw.unit_precision = "floor_band";
      raw.fields.floor_level = floor === null ? { state: "withheld" } : { state: "confirmed", value: floor, provenance: "owner_intake" };
      raw.fields.taxes_and_fees_included = { state: "excluded", provenance: "owner_intake", note: { vi, en } };
      const d = load(raw);
      return LOCALES.map((l) => model(d, l).page.description.join(" ")).join(" ");
    };
    for (const [vi, en] of [
      ["Phí quản lý cho căn hộ tầng 16", "Fees"], ["Phí ở Tầng: 16.", "Fees"], ["Phí lầu 16", "Fees"], ["Phí", "Management fee for the apartment on floor 16"],
      ["Phí", "The 16th floor pays its own fees"], ["Phí", "Level 16 fees"], ["Phí tầng 16".normalize("NFD"), "Fees"],
    ] as const) for (const floor of [16, "16", null]) expect(say(vi, en, floor), `${vi} / ${en} / ${floor}`).not.toMatch(/16(?!\d)/);
    expect(say("Phí của tòa nhà 25 tầng, trả ở tầng 1", "Paid on floor 1 of 25 floors")).toMatch(/trả ở tầng 1.*Paid on floor 1/s);
    expect(say("Phí cho tầng 10-20", "Fees for floors 10-20", null)).toContain("tầng 10-20");
  });

  it("gives a home a number only when its address has one", () => {
    expect(listingCode("can-ho-2pn-vinhomes-ocean-park-k7m4x9p2qd")).toBe("K7M4X9P2QD");
    // A name from before short IDs holds the unit.
    expect(listingCode("zr3-1615")).toBeNull();
  });
});

describe("what may be called 3D", () => {
  const stage = (still: string | null) => {
    const copy = getCopy("vi");
    const P = copy.portal;
    return renderToStaticMarkup(
      createElement(TourStage, {
        locale: "vi", tour: { src: "https://t.test/i.html", sizeMb: 90, views: [], poster: "/poster.jpg", still }, photos: [], toursOrigin: "https://t.test", tourMode: "live", initialView: null, title: "t",
        copy: { stage: { title: P.detail_stage_title, note: P.detail_stage_note, enter: P.detail_enter }, media: copy.listing.media, renderCaption: "render", tourCard: copy.listing.tour_card, hud: copy.hud, common: copy.common, tourReady: "" },
      }),
    );
  };
  const badge = getCopy("vi").listing.media.render_3d_badge;

  it("labels only a picture from inside the tour as 3D; the poster is a photo", () => {
    expect(stage("/tour-still.jpg")).toContain(`>${badge}<`);
    expect(stage("/tour-still.jpg")).not.toContain("/poster.jpg");
    expect(stage(null)).toContain("/poster.jpg");
    expect(stage(null)).not.toContain(`>${badge}<`);
    expect(stage(null)).toContain(getCopy("vi").listing.media.real_photo_caption);
  });

  it("publishes the still's address only when the bundle has one", () => {
    expect(model(pilot(), "vi").view.tour).toMatchObject({ still: null, poster: expect.stringMatching(/poster\.jpg$/) });
    const raw = structuredClone(zr3Raw) as unknown as { tour: Record<string, unknown> };
    raw.tour.still = "tour-still.jpg";
    expect(model(load(raw), "vi").view.tour!.still).toMatch(/tour-still\.jpg$/);
    raw.tour.still = "poster.jpg";
    expect(() => load(raw)).toThrow();
  });
});

describe("the supply link in the tour window's top bar", () => {
  const link = (href: string | null | undefined, copy?: { label: string; shortLabel?: string }) => renderToStaticMarkup(createElement(TourSupplyCta, { href, copy }));
  const labels = (locale: Locale) => ({ label: getCopy(locale).listing.supply_cta.page_banner_cta, shortLabel: getCopy(locale).portal.nav_post });

  it.each(LOCALES)("shows the short label on phones and the full one from sm up, and keeps the referral (%s)", (locale) => {
    const { label, shortLabel } = labels(locale);
    const html = link("/create?ref=MIRA-0123456789ABCDEF&lang=en", labels(locale));
    expect(html).toContain('data-testid="tour-shell-supply-cta"');
    expect(html).toContain('href="/create?ref=MIRA-0123456789ABCDEF&amp;lang=en"');
    expect(html).toContain(`<span class="sm:hidden">${shortLabel}</span>`);
    expect(html).toContain(`<span class="hidden sm:inline">${label}</span>`);
    expect(link("/create", { label })).toContain(`>${label}</a>`);
  });

  it("opens only external targets in a new tab", () => {
    for (const href of ["/create", "/r/MIRA-0123456789ABCDEF?next=%2Fcreate"]) expect(link(href, labels("vi"))).not.toMatch(/target=|rel=/);
    for (const href of ["https://example.com/list", "HTTP://example.com/list"]) expect(link(href, labels("vi"))).toContain('target="_blank" rel="noopener noreferrer"');
  });

  it("is absent without a safe target or without copy", () => {
    for (const href of [undefined, null, "", "//evil.test", "/\\evil.test", "javascript:alert(1)", "mailto:a@b.test"]) expect(link(href, labels("vi")), String(href)).toBe("");
    expect(link("/create")).toBe("");
  });
});

describe("Mira on the page", () => {
  it.each(LOCALES)("is a chat window before any script runs: greeting, questions, message field (%s)", (locale) => {
    const copy = getCopy(locale);
    const d = pilot();
    const props = {
      slug: d.slug, locale, chips: buildQuickChips(d, locale), views: [], photos: [], signInUrl: "/signin",
      copy: { mira: copy.mira, hud: copy.hud, common: copy.common, chat: copy.portal, askOwnerChip: "", contactChip: "" },
      children: createElement(MiraChatBox, {}),
    };
    const html = renderToStaticMarkup(createElement(MiraRoot, props));
    for (const s of [copy.portal.mira_role, copy.portal.mira_greeting, copy.portal.mira_suggest_label]) expect(html).toContain(s);
    expect(html).toContain(`placeholder="${copy.portal.mira_placeholder}"`);
    expect(html).toContain(`aria-label="${copy.portal.mira_send}"`);
    expect(html.match(/data-chip=/g)).toHaveLength(3);
  });
});

describe("home page", () => {
  const render = async (sp: Record<string, string>) => {
    vi.stubEnv("MIRASA_FIXTURE_MODE", "1");
    try {
      return renderToStaticMarkup(await HomePage({ searchParams: Promise.resolve(sp) }));
    } finally {
      vi.unstubAllEnvs();
    }
  };

  it("keeps language and referral through a search", async () => {
    const html = await render({ lang: "en", ref: "MIRA-0123456789ABCDEF", beds: "2" });
    expect(html).toContain('name="lang" value="en"');
    expect(html).toContain('name="ref" value="MIRA-0123456789ABCDEF"');
    expect(html).toContain('data-testid="listing-card"');
    expect(html.match(/<h1/g)).toHaveLength(1);
  });

  it("says honestly that nothing is for sale", async () => {
    const html = await render({ deal: "sale" });
    expect(html).toContain(getCopy("vi").portal.empty_buy_title);
    expect(html).not.toContain('data-testid="listing-card"');
  });

  it("takes a visitor who taps 3D straight into the tour", () => {
    const html = renderToStaticMarkup(createElement(ListingCard, { home: model(pilot(), "vi"), locale: "vi", copy: getCopy("vi") }));
    expect(html).toContain('href="/p/zr3-1615?enter=1#tour"');
    const none = { ...model(load(structuredClone(brokerRaw)), "vi") };
    none.view = { ...none.view, tour: null };
    expect(renderToStaticMarkup(createElement(ListingCard, { home: none, locale: "vi", copy: getCopy("vi") }))).not.toContain("enter=1");
  });
});
