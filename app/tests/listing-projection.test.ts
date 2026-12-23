/**
 * Slice A3 gate tests (§3.4.8, §3.4.4, §4.3, §8.2):
 *  - ZR3-1615 JSON-LD equals contracts/fixtures/zr3-1615.jsonld.expected.json
 *  - owner text containing `</script><script>` is escaped in the JSON-LD script
 *  - a floor_band listing leaks no unit number / exact floor / stack anywhere
 *    (projection, metadata, view model, quick answers, server-rendered HTML)
 *  - locked copy loader, Tier-0 chip fallbacks, loader guards, host bridge rules
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import * as React from "react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import zr3Raw from "../../contracts/fixtures/zr3-1615.listing.json";
import brokerRaw from "../../contracts/fixtures/broker-floor-band.listing.json";
import expectedJsonLd from "../../contracts/fixtures/zr3-1615.jsonld.expected.json";
import { getCopy, interpolate, resolveLocale } from "@/lib/listings/copy";
import { DEFAULT_PROJECTION_CONFIG, getListingPageConfig } from "@/lib/listings/config";
import { loadPublishedListing, toPublicListing, type ListingSource } from "@/lib/listings/loader";
import { toPublicDossier } from "@/lib/listings/privacy";
import {
  buildJsonLd,
  buildShareMetadata,
  serializeJsonLd,
  shareMetaTags,
} from "@/lib/listings/projection";
import { buildQuickChips } from "@/lib/listings/quick";
import { parseListing, type ListingV1 } from "@/lib/listings/schema";
import { buildListingView } from "@/lib/listings/view-model";
import { DetailSections } from "@/components/listing/DetailSections";
import { KeyFacts, ListingHeading } from "@/components/listing/ListingHeading";
import { PriceRail } from "@/components/listing/PriceRail";
import { RoomBrowser } from "@/components/listing/RoomBrowser";
import { SiteHeader } from "@/components/site/SiteHeader";
import { buildPageModel } from "@/lib/listings/page-model";
import { parseTourMessage } from "@/components/tour/bridge-protocol";
import { TourBridgeHost } from "@/components/tour/TourBridgeHost";

// vitest.config.ts (A0) uses esbuild's classic JSX runtime for imported .tsx views.
(globalThis as unknown as { React: typeof React }).React = React;

const zr3 = (): ListingV1 => parseListing(structuredClone(zr3Raw));
const broker = (): ListingV1 => parseListing(structuredClone(brokerRaw));
const pageConfig = { ...DEFAULT_PROJECTION_CONFIG, toursOrigin: DEFAULT_PROJECTION_CONFIG.assetBase };

// ---------------------------------------------------------------------------
describe("locked copy loader", () => {
  it("VI and EN expose the identical key set", () => {
    const keys = (o: unknown, p = ""): string[] =>
      o && typeof o === "object"
        ? Object.entries(o as Record<string, unknown>).flatMap(([k, v]) => keys(v, `${p}${k}.`))
        : [p];
    expect(keys(getCopy("vi")).sort()).toEqual(keys(getCopy("en")).sort());
  });

  it("is consumed verbatim from contracts/copy.json", () => {
    const raw = JSON.parse(readFileSync(path.resolve(__dirname, "../../contracts/copy.json"), "utf8"));
    expect(getCopy("vi").listing.tour_card.enter_cta).toBe(raw.locales.vi.listing.tour_card.enter_cta);
    expect(getCopy("en").mira.drawer_title).toBe(raw.locales.en.mira.drawer_title);
  });

  it("defaults to vi and honours ?lang=en", () => {
    expect(resolveLocale(undefined)).toBe("vi");
    expect(resolveLocale("EN")).toBe("en");
    expect(resolveLocale(["en", "vi"])).toBe("en");
    expect(resolveLocale("fr")).toBe("vi");
  });

  it("interpolates once and never expands owner text recursively", () => {
    expect(interpolate("Enter 3D tour · {sizeMb} MB", { sizeMb: 61 })).toBe("Enter 3D tour · 61 MB");
    expect(interpolate("{a} {b}", { a: "{b}", b: "x" })).toBe("{b} x");
    expect(interpolate("{missing}", {})).toBe("{missing}");
  });

  it("renders the top-bar broker supply CTA pill with locked copy and ref+lang href", () => {
    for (const locale of ["vi", "en"] as const) {
      const copy = getCopy(locale);
      const supplyHref = locale === "en" ? "/create?ref=MIRA-0123456789ABCDEF&lang=en" : "/create?ref=MIRA-0123456789ABCDEF";
      const html = renderToStaticMarkup(
        createElement(SiteHeader, {
          locale,
          copy,
          localeHref: (l: "vi" | "en") => (l === "en" ? "/p/zr3-1615?lang=en" : "/p/zr3-1615"),
          supplyHref,
        }),
      );
      expect(html).toContain('data-testid="top-bar-supply-cta"');
      expect(html).toContain(copy.site.header.nav_list_property);
      expect(html).toContain(supplyHref.replaceAll("&", "&amp;"));
    }
  });
});

// ---------------------------------------------------------------------------
describe("Schema.org JSON-LD projection", () => {
  it("ZR3-1615 matches the checked-in expectation exactly", () => {
    const ld = buildJsonLd(toPublicDossier(zr3()));
    expect(ld).toStrictEqual(expectedJsonLd);
    // Same key order as the fixture, so the serialised output is byte-stable.
    expect(JSON.stringify(ld)).toBe(JSON.stringify(expectedJsonLd));
  });

  it("escapes </script><script> in owner text and round-trips the value", () => {
    const d = zr3();
    const evil = "</script><script>alert(1)</script> & \u2028";
    const note = d.fields.fee_responsibility_note;
    if (note.state !== "confirmed") throw new Error("fixture changed");
    note.display = { vi: evil, en: evil };
    const ld = buildJsonLd(toPublicDossier(d))!;
    const out = serializeJsonLd(ld);
    expect(out).not.toMatch(/<\/?script/i);
    expect(out).not.toContain("<");
    expect(out).not.toContain(">");
    expect(out).toContain("\\u003c/script\\u003e");
    expect(JSON.parse(out).description).toContain(evil);

    // The rendered <script> element contains exactly one closing tag.
    const html = renderToStaticMarkup(
      createElement("script", { type: "application/ld+json", dangerouslySetInnerHTML: { __html: out } }),
    );
    expect(html.match(/<\/script>/g)).toHaveLength(1);
  });

  it("emits petsAllowed only for a stated policy and drops it when unknown", () => {
    const d = zr3();
    d.fields.pet_policy = { state: "excluded", value: false, provenance: "owner_intake" };
    expect((buildJsonLd(d)!.mainEntity as Record<string, unknown>).petsAllowed).toBe(false);
    d.fields.pet_policy = { state: "unknown" };
    expect(buildJsonLd(d)!.mainEntity).not.toHaveProperty("petsAllowed");
  });

  it("omits unknown and withheld facts (no availability, leaseLength, floor for bands)", () => {
    const ld = JSON.stringify(buildJsonLd(toPublicDossier(broker())));
    expect(ld).not.toMatch(/availability|leaseLength|floorLevel/);
    expect(ld).toContain('"petsAllowed":false');
  });

  it("noindex listings get no JSON-LD and a robots noindex", () => {
    const d = zr3();
    d.noindex = true;
    expect(buildJsonLd(d)).toBeNull();
    expect(buildShareMetadata(d, "vi").robots).toBe("noindex,nofollow");
  });
});

describe("Open Graph / Twitter projection", () => {
  it("ZR3-1615 uses the locked templates, canonical URL and og.jpg", () => {
    const meta = buildShareMetadata(toPublicDossier(zr3()), "vi");
    const tags = Object.fromEntries(shareMetaTags(meta).map((t) => [t.key, t.content]));
    expect(tags).toEqual({
      "og:type": "website",
      "og:title": "Cho thuê căn hộ 2PN Zurich 3 · 1615 · Vinhomes Ocean Park",
      "og:description":
        "2 phòng ngủ, 2 vệ sinh, 74,6 m² tại Zurich 3, Vinhomes Ocean Park, Gia Lâm, Hà Nội. Giá 15.000.000 đ/tháng (Chưa bao gồm thuế và phí). Xem tour 3D và ảnh gốc trên Mirasa.",
      "og:url": "https://mirasa.atumplatform.com/p/zr3-1615",
      "og:site_name": "Mirasa",
      "og:locale": "vi_VN",
      "og:locale:alternate": "en_US",
      "og:image": expectedJsonLd.image[0],
      "og:image:width": "1200",
      "og:image:height": "630",
      "twitter:card": "summary_large_image",
      "twitter:title": "Cho thuê căn hộ 2PN Zurich 3 · 1615 · Vinhomes Ocean Park",
      "twitter:description": tags["og:description"],
      "twitter:image": expectedJsonLd.image[0],
    });
  });

  it("English share metadata uses the EN templates", () => {
    const meta = buildShareMetadata(toPublicDossier(zr3()), "en");
    expect(meta.title).toBe("2BR Apartment for Rent · Zurich 3 · 1615, Vinhomes Ocean Park");
    expect(meta.canonical).toBe("https://mirasa.atumplatform.com/p/zr3-1615?lang=en");
    expect(meta.og.locale).toBe("en_US");
  });
});

// ---------------------------------------------------------------------------
describe("unit-precision privacy guard", () => {
  const SECRETS = ["0712B", "CH07"];

  /** A broker dossier where an upstream writer wrongly left the unit and stack in. */
  function poisonedBroker(): ListingV1 {
    const d = broker();
    d.fields.unit_number = { state: "confirmed", value: "0712B", provenance: "owner_intake", display: { vi: "0712B", en: "0712B" } };
    d.fields.floor_level = { state: "confirmed", value: 7, provenance: "owner_intake", display: { vi: "Tầng 7", en: "Floor 7" } };
    d.fields.plan_status = {
      state: "confirmed",
      value: "verified",
      stack: "CH07",
      provenance: "verified_plan",
      source: "Sheet for stack CH07",
      display: { vi: "Mặt bằng đã đối chiếu (trục CH07)", en: "Verified floor plan (stack CH07)" },
    };
    d.title = { vi: "West B · 0712B", en: "West B · 0712B" };
    d.media[0].short_description = "Living room of 0712B";
    d.media[0].short_description_vi = "Phòng khách 0712B";
    return d;
  }

  async function renderAll(d: ListingV1, locale: "vi" | "en"): Promise<string> {
    const copy = getCopy(locale);
    const view = buildListingView(d, locale, pageConfig);
    const page = buildPageModel(d, view);
    return [
      JSON.stringify(page),
      renderToStaticMarkup(createElement(ListingHeading, { page, planSourceLabel: copy.listing.plan_badge.source_label })),
      renderToStaticMarkup(createElement(KeyFacts, { page, label: "facts" })),
      renderToStaticMarkup(createElement(PriceRail, { price: page.price, copy })),
      renderToStaticMarkup(createElement(DetailSections, { page, dimensionCaveat: view.dimensionCaveat, copy })),
      renderToStaticMarkup(
        createElement(RoomBrowser, { rooms: page.rooms, roomsWithoutPhotos: page.roomsWithoutPhotos, tourAvailable: true, renderBadge: copy.listing.media.render_3d_badge, copy }),
      ),
    ].join("\n");
  }

  it("the plain floor_band fixture emits no floor, unit or stack anywhere", async () => {
    const listing = toPublicListing(brokerRaw.slug, { dossier: structuredClone(brokerRaw) }, "fixture")!;
    const d = listing.dossier;
    for (const locale of ["vi", "en"] as const) {
      const surfaces = [
        serializeJsonLd(buildJsonLd(d)),
        JSON.stringify(buildShareMetadata(d, locale)),
        JSON.stringify(buildListingView(d, locale, pageConfig)),
        JSON.stringify(buildQuickChips(d, locale)),
        await renderAll(d, locale),
      ].join("\n");
      // A stack *value*, the stack label, or a JSON-LD floor (the view model's
      // `"stack":null` key is expected and fine).
      const hit = /floorLevel|"stack":"|Trục căn|Unit stack/.exec(surfaces);
      expect(hit ? surfaces.slice(Math.max(0, hit.index - 80), hit.index + 40) : null).toBeNull();
      const view = buildListingView(d, locale, pageConfig);
      expect(view.plan.stack).toBeNull();
      expect(view.facts.withheld.map((r) => r.key)).toEqual(expect.arrayContaining(["floor_level", "unit_number"]));
      expect(view.keyStats.map((s) => s.value)).toContain(locale === "vi" ? "Tầng trung" : "Mid floor");
    }
    expect(buildShareMetadata(d, "en").title).toBe("2BR Apartment for Rent at West B, Masteri West Heights");
  });

  it("scrubs a mistakenly confirmed unit/floor/stack from every surface", async () => {
    const d = toPublicDossier(poisonedBroker());
    expect(d.fields.unit_number.state).toBe("withheld");
    expect(d.fields.floor_level.state).toBe("withheld");
    for (const locale of ["vi", "en"] as const) {
      const surfaces = [
        serializeJsonLd(buildJsonLd(d)),
        JSON.stringify(buildShareMetadata(d, locale)),
        JSON.stringify(buildListingView(d, locale, pageConfig)),
        JSON.stringify(buildQuickChips(d, locale)),
        JSON.stringify(d),
        await renderAll(d, locale),
      ].join("\n");
      for (const secret of SECRETS) expect(surfaces).not.toContain(secret);
      expect(surfaces).not.toMatch(/Tầng 7|Floor 7|floorLevel/);
    }
  });

  it("the DB precision wins when it is stricter than the dossier body", async () => {
    const raw = structuredClone(zr3Raw);
    const listing = toPublicListing(raw.slug, { dossier: raw, unitPrecision: "floor_band" }, "custom")!;
    const all = [
      serializeJsonLd(buildJsonLd(listing.dossier)),
      JSON.stringify(buildShareMetadata(listing.dossier, "vi")),
      JSON.stringify(buildListingView(listing.dossier, "vi", pageConfig)),
      await renderAll(listing.dossier, "vi"),
    ]
      .join("\n")
      // The pilot's slug and opaque listing key contain the digits; real non-exact
      // listings get a random slug (§3.4.4). Everything else must be clean.
      .replaceAll("zr3-1615", "<slug>")
      .replaceAll(zr3Raw.listing_key, "<key>");
    expect(all).not.toContain("1615");
    expect(all).not.toContain("CH15");
    expect(all).not.toMatch(/floorLevel|Tầng 16/);
  });

  it("exact precision keeps the confirmed unit, floor and stack (positive control)", () => {
    const view = buildListingView(toPublicDossier(zr3()), "en", pageConfig);
    expect(view.title).toBe("Zurich 3 · 1615");
    expect(view.plan).toMatchObject({ status: "verified", stack: { value: "CH15" } });
    expect(view.keyStats.map((s) => s.value)).toContain("Floor 16");
  });
});

// ---------------------------------------------------------------------------
describe("page view model and quick answers", () => {
  it("groups ZR3 facts into confirmed / excluded / unknown with the fee note attached", () => {
    const view = buildListingView(toPublicDossier(zr3()), "vi", pageConfig);
    expect(view.price).toMatchObject({ headline: "15 triệu", suffix: "/tháng", exact: "15.000.000 đ/tháng" });
    expect(view.feeNote?.text).toBe(zr3Raw.fields.fee_responsibility_note.display.vi);
    expect(view.facts.excluded.map((r) => r.key)).toEqual(["taxes_and_fees_included"]);
    expect(view.facts.unknown.map((r) => r.key)).toEqual(
      expect.arrayContaining(["management_fee_vnd", "min_lease_months", "availability_date", "pet_policy", "parking_policy"]),
    );
    // Sale-only and redundant fields are not offered as unknowns.
    expect(view.facts.unknown.map((r) => r.key)).not.toContain("legal_status");
    expect(view.facts.unknown.map((r) => r.key)).not.toContain("floor_band");
    expect(view.moveIn?.value).toContain("60.000.000");
    expect(view.tour?.sizeMb).toBe(61);
    expect(view.photos).toHaveLength(12);
    expect(view.photos.every((p) => p.viewId === null || view.tour!.views.some((v) => v.id === p.viewId))).toBe(true);
  });

  it("chip fallbacks answer from confirmed facts and escalate unknowns honestly", () => {
    const chips = Object.fromEntries(buildQuickChips(toPublicDossier(zr3()), "en").map((c) => [c.key, c]));
    expect(chips.rent_and_deposit.answers.map((a) => a.fieldKey)).toEqual([
      "list_price",
      "deposit_months",
      "taxes_and_fees_included",
    ]);
    expect(chips.move_in_total.answers[0].text).toBe(
      "Estimated move-in subtotal is 60,000,000 VND (1 month deposit + 3 months paid in advance).",
    );
    expect(chips.management_fee.answers[0]).toMatchObject({
      state: "unknown",
      text: "Management fee isn't in the listed info yet. You can send this question directly to the owner below.",
      askOwner: { fieldKey: "management_fee_vnd" },
    });
    const vi = Object.fromEntries(buildQuickChips(toPublicDossier(zr3()), "vi").map((c) => [c.key, c]));
    expect(vi.pets.answers[0].text).toBe(
      "Thông tin về thú cưng chưa được chủ nhà ghi trên tin đăng. Bạn có thể gửi câu hỏi trực tiếp tới chủ nhà bên dưới.",
    );
  });
});

// ---------------------------------------------------------------------------
describe("listing loader", () => {
  const source = (dossier: unknown): ListingSource => ({ kind: "custom", findPublishedBySlug: async () => ({ dossier }) });

  it("serves fixtures in MIRASA_FIXTURE_MODE and refuses it in production", async () => {
    vi.stubEnv("MIRASA_FIXTURE_MODE", "1");
    vi.stubEnv("MIRASA_ENV", "development");
    expect((await loadPublishedListing("zr3-1615"))?.source).toBe("fixture");
    vi.stubEnv("MIRASA_ENV", "production");
    vi.stubEnv("DATABASE_URL", "");
    expect(await loadPublishedListing("zr3-1615")).toBeNull();
    vi.unstubAllEnvs();
  });

  it("rejects bad slugs, slug mismatches, invalid and inactive dossiers", async () => {
    expect(await loadPublishedListing("../etc", source(zr3Raw))).toBeNull();
    expect(await loadPublishedListing("zr3-1616", source(zr3Raw))).toBeNull();
    expect(await loadPublishedListing("zr3-1615", source({ ...zr3Raw, fields: "x" }))).toBeNull();
    expect(await loadPublishedListing("zr3-1615", source({ ...zr3Raw, standard_status: "Withdrawn" }))).toBeNull();
    expect((await loadPublishedListing("zr3-1615", source(structuredClone(zr3Raw))))?.dossier.slug).toBe("zr3-1615");
  });

  it("fixture media placeholders and mock tours are off in production", () => {
    const prod = getListingPageConfig({ MIRASA_ENV: "production", MIRASA_FIXTURE_MODE: "1", MIRASA_TOUR_MOCK: "1" } as unknown as NodeJS.ProcessEnv);
    expect(prod.tourMode).toBe("live");
    expect(prod.assetBase).toBe("https://mirasa-tours.atumplatform.com");
    const dev = getListingPageConfig({ MIRASA_FIXTURE_MODE: "1", MIRASA_TOUR_MOCK: "1" } as unknown as NodeJS.ProcessEnv);
    expect(dev.tourMode).toBe("mock");
    expect(dev.assetBase).toBe("/p/_fixture/media");
    expect(getListingPageConfig({ MIRASA_SUPPLY_CTA_URL: "javascript:alert(1)" } as unknown as NodeJS.ProcessEnv).supplyCtaUrl).toBe(
      "/#list-your-property",
    );
  });
});

// ---------------------------------------------------------------------------
describe("mirasa.tour/1 host bridge", () => {
  const TOURS = "https://mirasa-tours.atumplatform.com";

  class FakeWindow {
    listeners = new Set<(e: MessageEvent) => void>();
    addEventListener(_t: string, l: (e: MessageEvent) => void) {
      this.listeners.add(l);
    }
    removeEventListener(_t: string, l: (e: MessageEvent) => void) {
      this.listeners.delete(l);
    }
    deliver(data: unknown, origin: string, source: unknown) {
      for (const l of this.listeners) l({ data, origin, source } as MessageEvent);
    }
  }

  let win: FakeWindow;
  let frameWin: { postMessage: ReturnType<typeof vi.fn> };
  let host: TourBridgeHost;
  const sent = () => frameWin.postMessage.mock.calls.map((c) => c[0] as Record<string, unknown>);

  beforeEach(() => {
    vi.useFakeTimers();
    win = new FakeWindow();
    frameWin = { postMessage: vi.fn() };
    host = new TourBridgeHost({
      toursOrigin: TOURS,
      locale: "vi",
      features: { mira: true, cta: false },
      knownViews: ["living", "kitchen"],
      win: win as unknown as Window,
    });
    host.attach({ contentWindow: frameWin } as unknown as HTMLIFrameElement);
  });
  afterEach(() => {
    host.destroy();
    vi.useRealTimers();
  });

  const hello = { p: "mirasa.tour/1", t: "tour.hello", v: 1, engine: { name: "godot", version: "4.4" } };

  it("ignores wrong origin, wrong source and foreign protocol", () => {
    win.deliver(hello, "https://evil.example", frameWin);
    win.deliver(hello, TOURS, {});
    win.deliver({ ...hello, p: "other/1" }, TOURS, frameWin);
    win.deliver({ ...hello, extra: 1 }, TOURS, frameWin);
    expect(frameWin.postMessage).not.toHaveBeenCalled();
  });

  it("replies host.ready with exact targetOrigin and reuses the nonce on retried hello", () => {
    win.deliver(hello, TOURS, frameWin);
    win.deliver(hello, TOURS, frameWin);
    const calls = frameWin.postMessage.mock.calls;
    expect(calls).toHaveLength(2);
    expect(calls.every((c) => c[1] === TOURS)).toBe(true);
    expect(calls[0][0]).toMatchObject({ p: "mirasa.tour/1", t: "host.ready", locale: "vi", features: { mira: true, cta: false } });
    expect(calls[0][0].n).toBe(calls[1][0].n);
    expect(String(calls[0][0].n).length).toBeGreaterThanOrEqual(22);
  });

  it("replays pause reasons after ready, refuses unknown views and resolves acks", async () => {
    void host.setPause("host", true);
    win.deliver(hello, TOURS, frameWin);
    const n = sent()[0].n as string;
    // Wrong nonce ignored.
    win.deliver({ p: "mirasa.tour/1", t: "tour.ready", n: "x".repeat(24), views: [], photos: [] }, TOURS, frameWin);
    expect(host.isReady).toBe(false);
    win.deliver(
      { p: "mirasa.tour/1", t: "tour.ready", n, views: [{ id: "living", label: "Living" }, { id: "kitchen", label: "Kitchen" }], photos: [] },
      TOURS,
      frameWin,
    );
    expect(host.isReady).toBe(true);
    const pause = sent().find((m) => m.t === "cmd.pause")!;
    expect(pause).toMatchObject({ reason: "host", on: true, n });

    await expect(host.jump("garage")).resolves.toEqual({ ok: false, error: "unknown_view" });
    const p = host.jump("kitchen");
    const jump = sent().find((m) => m.t === "cmd.jump")!;
    win.deliver({ p: "mirasa.tour/1", t: "tour.ack", n, id: jump.id, ok: true }, TOURS, frameWin);
    await expect(p).resolves.toEqual({ ok: true });

    const late = host.setPause("chat-input", true);
    vi.advanceTimersByTime(3_100);
    await expect(late).resolves.toEqual({ ok: false, error: "timeout" });
  });

  it("validates message schemas strictly", () => {
    const n = "n".repeat(24);
    expect(parseTourMessage({ p: "mirasa.tour/1", t: "tour.ack", n, id: "cmd_1", ok: true })).not.toBeNull();
    expect(parseTourMessage({ p: "mirasa.tour/1", t: "tour.ack", n, id: "cmd_1", ok: "yes" })).toBeNull();
    expect(parseTourMessage({ p: "mirasa.tour/1", t: "tour.ack", id: "cmd_1", ok: true })).toBeNull();
    expect(parseTourMessage({ p: "mirasa.tour/1", t: "tour.ui", n, event: "mira_button", url: "x" })).toBeNull();
    expect(parseTourMessage({ p: "mirasa.tour/1", t: "tour.error", n, code: "webgl_lost", pad: "x".repeat(17000) })).toBeNull();
    expect(parseTourMessage({ p: "mirasa.tour/1", t: "cmd.jump", n, id: "x", view_id: "living" })).toBeNull();
  });
});
