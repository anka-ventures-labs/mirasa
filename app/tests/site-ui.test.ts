/**
 * Wave 1 "Enfilade" UI: brand assets, palette contrast, legal pages, site chrome, listing
 * tiers, video cover, floor-band masking and the localized owner reply form.
 */
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { NextRequest } from "next/server";
import React, { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import brokerRaw from "../../contracts/fixtures/broker-floor-band.listing.json";
import zr3Raw from "../../contracts/fixtures/zr3-1615.listing.json";
import PrivacyPage from "@/app/privacy/page";
import TermsPage from "@/app/terms/page";
import { OwnerReplyForm } from "@/components/account/ReplyForm";
import { describeReplyValue, parseAmount, parseReplyValue, replyErrorKey, type ReplyField } from "@/components/account/reply-value";
import { buildSitemap } from "@/app/sitemap";
import { addWorkingDays, OwnerTasks, TourRequests } from "@/components/account/OwnerTasks";
import { SignInCard } from "@/components/account/SignInCard";
import type { IntakeJob } from "@/components/intake/intake-client";
import { DetailSections } from "@/components/listing/DetailSections";
import { KeyFacts, ListingHeading } from "@/components/listing/ListingHeading";
import { PriceRail } from "@/components/listing/PriceRail";
import { RoomBrowser } from "@/components/listing/RoomBrowser";
import { VideoSection } from "@/components/listing/VideoSection";
import { SiteFooter } from "@/components/site/SiteFooter";
import { withTourLocale } from "@/components/tour/TourStage";
import { DEFAULT_PROJECTION_CONFIG } from "@/lib/listings/config";
import { getCopy } from "@/lib/listings/copy";
import { fixtureListingSource, toPublicListing } from "@/lib/listings/loader";
import { videoPosterUrl } from "@/lib/listings/media";
import { buildPageModel, unknownTier } from "@/lib/listings/page-model";
import { buildQuickChips, prioritizeChips } from "@/lib/listings/quick";
import type { ListingV1, Locale } from "@/lib/listings/schema";
import { buildListingView, factOptionLabels } from "@/lib/listings/view-model";
import { LOCALE_HEADER, localizedPath } from "@/lib/site/locale";
import { middleware } from "@/middleware";

(globalThis as unknown as { React: typeof React }).React = React;

const ROOT = path.resolve(__dirname, "..");
const read = (p: string) => readFileSync(path.join(ROOT, p));
const LOCALES = ["vi", "en"] as const;
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#x27;");
const text = (html: string) => html.replace(/<[^>]+>/g, " ");
const cfg = { ...DEFAULT_PROJECTION_CONFIG, toursOrigin: DEFAULT_PROJECTION_CONFIG.assetBase };

function load(raw: unknown, slug: string, precision?: "exact" | "floor_band" | "hidden"): ListingV1 {
  const listing = toPublicListing(slug, { dossier: structuredClone(raw), ...(precision ? { unitPrecision: precision } : {}) } as Parameters<typeof toPublicListing>[1], "fixture");
  if (!listing) throw new Error("fixture rejected");
  return listing.dossier;
}
const zr3 = () => load(zr3Raw, "zr3-1615");

function listingHtml(dossier: ListingV1, locale: Locale): string {
  const copy = getCopy(locale);
  const view = buildListingView(dossier, locale, cfg);
  const page = buildPageModel(dossier, view);
  return [
    createElement(ListingHeading, { page, planSourceLabel: copy.listing.plan_badge.source_label }),
    createElement(KeyFacts, { page, label: "facts" }),
    createElement(PriceRail, { price: page.price, copy }),
    createElement(RoomBrowser, { rooms: page.rooms, roomsWithoutPhotos: page.roomsWithoutPhotos, tourAvailable: true, renderBadge: copy.listing.media.render_3d_badge, copy }),
    createElement(DetailSections, { page, dimensionCaveat: view.dimensionCaveat, copy }),
  ].map((el) => renderToStaticMarkup(el as React.ReactElement)).join("\n");
}

describe("Enfilade brand assets and palette", () => {
  it("ships a valid favicon, svg icon and 180px apple icon", () => {
    const ico = read("src/app/favicon.ico");
    expect([...ico.subarray(0, 4)]).toEqual([0, 0, 1, 0]);
    expect(ico.readUInt16LE(4)).toBeGreaterThanOrEqual(2);
    expect(read("src/app/icon.svg").toString()).toMatch(/^\s*(<\?xml[^>]*>\s*)?<svg/);
    expect(read("src/app/icon.svg").toString()).toBe(read("public/brand/icon.svg").toString());
    const png = read("src/app/apple-icon.png");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(180);
  });

  it("self-hosts every declared font as woff2, with a Vietnamese subset", () => {
    const css = read("src/app/globals.css").toString();
    const fonts = [...css.matchAll(/url\("(\/fonts\/[^"]+)"\)/g)].map((m) => m[1]!);
    expect(fonts).toHaveLength(3);
    for (const f of fonts) expect(read(`public${f}`).subarray(0, 4).toString()).toBe("wOF2");
    expect(css).toMatch(/vietnamese\.woff2[^}]*U\+1EA0-1EF9/);
  });

  it("keeps text at 4.5:1 or better, and body text at 7:1", () => {
    const css = read("src/app/globals.css").toString();
    const color = (n: string) => {
      const hex = new RegExp(`--color-${n}: #([0-9a-f]{6});`).exec(css)?.[1];
      if (!hex) throw new Error(`missing token ${n}`);
      return hex.match(/../g)!.map((h) => parseInt(h, 16));
    };
    const lum = (c: number[]) => {
      const [r, g, b] = c.map((v) => (v / 255 <= 0.04045 ? v / 255 / 12.92 : ((v / 255 + 0.055) / 1.055) ** 2.4));
      return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
    };
    const ratio = (a: string, b: string) => {
      const [hi, lo] = [lum(color(a)), lum(color(b))].sort((x, y) => y - x);
      return (hi! + 0.05) / (lo! + 0.05);
    };
    for (const surface of ["paper", "paper-2", "paper-3"]) {
      for (const ink of ["ink", "ink-2"]) expect(ratio(ink, surface), `${ink}/${surface}`).toBeGreaterThanOrEqual(7);
      for (const ink of ["ink-3", "accent", "ok", "warn"]) expect(ratio(ink, surface), `${ink}/${surface}`).toBeGreaterThanOrEqual(4.5);
    }
    expect(ratio("lamp", "walnut")).toBeGreaterThanOrEqual(7);
    expect(ratio("ink-2", "lamp")).toBeGreaterThanOrEqual(4.5);
    expect(ratio("line-strong", "paper")).toBeGreaterThanOrEqual(3);
  });

  it("sets no text below 12px", () => {
    const files = readdirSync(path.join(ROOT, "src"), { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".tsx"));
    for (const f of files) {
      for (const m of read(`src/${f}`).toString().matchAll(/text-\[([\d.]+)px\]/g)) expect(Number(m[1]), f).toBeGreaterThanOrEqual(12);
    }
  });
});

describe("legal pages and site chrome", () => {
  it.each(LOCALES)("renders every locked legal section and only the operator alias (%s)", async (locale) => {
    const copy = getCopy(locale);
    for (const [Page, doc] of [[PrivacyPage, copy.legal.privacy], [TermsPage, copy.legal.terms]] as const) {
      const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve(locale === "en" ? { lang: "en" } : {}) }));
      expect(html).toContain(escapeHtml(doc.title));
      expect(html).toContain(escapeHtml(doc.summary_body));
      for (const [id, s] of Object.entries(doc.sections as Record<string, { title: string; body: string }>)) {
        expect(html).toContain(`href="#${id}"`);
        expect(html).toContain(`id="${id}"`);
        expect(html).toContain(escapeHtml(s.title));
      }
      // One mailbox, no phone numbers, no client form.
      const mails = new Set(html.match(/[\w.+-]+@[\w-]+\.[\w.]*\w/g));
      expect([...mails]).toEqual(["support@atumplatform.com"]);
      expect(html).not.toMatch(/tel:|\+84|\b0\d{9}\b/);
    }
  });

  it.each(LOCALES)("footer carries the alias and links to both legal pages (%s)", (locale) => {
    const copy = getCopy(locale);
    const html = renderToStaticMarkup(createElement(SiteFooter, { locale, copy }));
    for (const s of [copy.site.footer.copyright, copy.site.footer.platform_note, copy.site.footer.location]) expect(html).toContain(escapeHtml(s));
    for (const p of ["/privacy", "/terms", "/create"]) expect(html).toContain(`href="${localizedPath(p, locale)}"`);
  });

  it("links the policies beside sign-in consent and accepts an empty submit", () => {
    const copy = getCopy("vi");
    const html = renderToStaticMarkup(
      createElement(SignInCard, {
        locale: "vi", next: "/create", googleEnabled: false, turnstileSiteKey: "", turnstileAction: "x", alreadySignedIn: false,
        boundReferralCode: null, captureReferralCode: null, providerError: false,
        subtitle: copy.auth_account.signin.context_create_subtitle, inviteOnly: false, legal: { privacy: "/privacy", terms: "/terms" },
        copy: { signin: copy.auth_account.signin, common: copy.common, turnstileLoading: "" },
      }),
    );
    expect(html).toContain('href="/privacy"');
    expect(html).toContain('href="/terms"');
    expect(html).toContain(copy.auth_account.signin.context_create_subtitle);
    expect(html).toContain(copy.auth_account.signin.email_code_explainer);
    // The empty field explains itself on submit, so the button is never disabled up front.
    expect(html).not.toMatch(/<button[^>]*disabled/);
  });

  it("keeps query and hash when switching locale", () => {
    expect(localizedPath("/p/x?ref=A#tour", "en")).toBe("/p/x?ref=A&lang=en#tour");
    expect(localizedPath("/p/x?ref=A&lang=en#tour", "vi")).toBe("/p/x?ref=A#tour");
  });

  it("middleware overwrites a client-sent locale header", async () => {
    const visit = async (url: string) =>
      middleware(new NextRequest(new URL(url, "https://mirasa.atumplatform.com"), { headers: { [LOCALE_HEADER]: "en", host: "mirasa.atumplatform.com" } }));
    expect((await visit("/")).headers.get(`x-middleware-request-${LOCALE_HEADER}`)).toBe("vi");
    expect((await visit("/?lang=en")).headers.get(`x-middleware-request-${LOCALE_HEADER}`)).toBe("en");
  });

  it("sitemap lists public pages and survives a database failure", async () => {
    const urls = (await buildSitemap(fixtureListingSource, "https://m.test")).map((e) => e.url);
    expect(urls).toEqual(expect.arrayContaining(["https://m.test/", "https://m.test/create", "https://m.test/privacy", "https://m.test/terms"]));
    expect(urls.some((u) => /account|signin|reply|intake/.test(u))).toBe(false);
    const down = await buildSitemap({ ...fixtureListingSource, listIndexable: async () => Promise.reject(new Error("down")) }, "https://m.test");
    expect(down).toHaveLength(4);
  });
});

describe("listing page", () => {
  it("ranks missing facts into three tiers and shows each fact once", () => {
    expect(unknownTier("management_fee_vnd", "vi", "ResidentialLease")).toBe("A");
    expect(unknownTier("smoking_policy", "vi", "ResidentialLease")).toBe("B");
    expect(unknownTier("ward", "vi", "ResidentialLease")).toBe("C");
    expect(unknownTier("foreigner_registration_supported", "en", "ResidentialLease")).toBe("A");
    expect(unknownTier("foreigner_registration_supported", "vi", "ResidentialLease")).toBe("B");
    for (const locale of LOCALES) {
      const html = listingHtml(zr3(), locale);
      const keys = [...html.matchAll(/data-fact="([^"]+)"/g)].map((m) => m[1]!);
      expect(keys.length).toBeGreaterThan(8);
      expect(new Set(keys).size).toBe(keys.length);
      // Tier C is counted in the summary, never listed.
      for (const c of ["furniture_items", "ward", "stories_total"]) expect(keys).not.toContain(c);
    }
  });

  it("never uses a 3D render as the walkthrough cover", () => {
    const d = zr3();
    const video = d.media.find((m) => m.media_category === "Video")!;
    const cover = (poster_url?: string) => videoPosterUrl(d, "https://a.test", { ...video, poster_url });
    expect(cover()).toBeNull();
    expect(cover("poster.jpg")).toBeNull();
    expect(cover("godot/og.jpg")).toBeNull();
    expect(cover("https://a.test/x/poster.jpg?v=1")).toBeNull();
    expect(cover("video/still.jpg")).toMatch(/\/video\/still\.jpg$/);
    const view = buildListingView(d, "vi", cfg);
    const html = renderToStaticMarkup(createElement(VideoSection, { video: view.video!, copy: { title: "t", subtitle: "s", noAudio: "n", play: "p" } }));
    expect(html).not.toMatch(/(poster|og)\.jpg/);
  });

  it("offers at most one unanswered quick question, after the answered ones", () => {
    const chips = prioritizeChips(buildQuickChips(zr3(), "vi"));
    const open = chips.map((c) => c.answers[0]?.state === "unknown");
    expect(open.filter(Boolean).length).toBeLessThanOrEqual(1);
    expect(open.slice(0, -1)).not.toContain(true);
  });

  it("passes the page language to the tour and keeps its query", () => {
    expect(withTourLocale("https://t.test/i.html?host=a#v", "en")).toBe("https://t.test/i.html?host=a&lang=en#v");
    expect(withTourLocale("https://t.test/i.html?lang=en", "vi")).toBe("https://t.test/i.html?lang=vi");
  });

  it.each(LOCALES)("floor-band and hidden listings leak no unit, floor or stack (%s)", (locale) => {
    // An exact dossier published at a stricter precision is the dangerous case.
    for (const precision of ["floor_band", "hidden"] as const) {
      const seen = text(listingHtml(load(zr3Raw, "zr3-1615", precision), locale));
      expect(seen).not.toMatch(/1615/);
      expect(seen).not.toMatch(/(Tầng|Floor)\s*16\b/i);
      expect(seen).not.toMatch(/CH\s?15/i);
    }
    const broker = text(listingHtml(load(brokerRaw, brokerRaw.slug), locale));
    expect(broker).not.toMatch(/(Tầng|Floor)\s*\d+/i);
  });
});

describe("owner account", () => {
  const job = (status: IntakeJob["status"], extra: Partial<IntakeJob> = {}): IntakeJob => ({ id: `job-${status}`, draftId: "d1", status, stateReason: null, createdAt: "2026-12-18T03:00:00Z", updatedAt: null, ...extra });
  const d = getCopy("vi").auth_account.dashboard;

  it("counts working days only", () => {
    // Friday 18 December 2026 plus three working days is Wednesday 23.
    expect(addWorkingDays(new Date("2026-12-18T03:00:00Z"), 3).toISOString()).toBe("2026-12-23T03:00:00.000Z");
  });

  it("lists what needs the owner, with a link to each thing", () => {
    const listing = { id: "l1", title: "Zurich 3", open_question_count: 2, can_answer: true, short_id: "7k3m9qx2rt" };
    const lead = { id: "lead1", name: "Lan", listing_title: "Zurich 3" };
    const props = { listings: [listing], leads: [lead], jobs: [job("needs_info", { stateReason: "Thiếu video" })], seenLeads: [], locale: "vi", d } as unknown as React.ComponentProps<typeof OwnerTasks>;
    const html = renderToStaticMarkup(createElement(OwnerTasks, props));
    expect(html).toContain(d.tasks_heading);
    expect(html).toContain("Thiếu video");
    expect(html).toContain('href="/intake/d1"');
    expect(html).toContain('href="/account/leads/lead1"');
    const question = html.slice(html.indexOf('data-testid="task-questions"'), html.indexOf('data-testid="task-needs-info"'));
    expect(question).toContain(`href="/account/listings/7k3m9qx2rt#questions" class="text-link">${d.tasks_reply_cta}`);
    expect(renderToStaticMarkup(createElement(OwnerTasks, { ...props, listings: [], jobs: [], seenLeads: ["lead1"] }))).toBe("");
  });

  it("estimates completion only while work is under way", () => {
    const render = (s: IntakeJob["status"]) => renderToStaticMarkup(createElement(TourRequests, { jobs: [job(s)], locale: "vi", d, jobStates: getCopy("vi").intake.job_states }));
    const expected = d.requests_expected_by.split("{")[0]!;
    expect(render("in_progress")).toContain(expected);
    expect(render("published")).not.toContain(expected);
  });
});

describe("owner reply", () => {
  const field = (key: string, kind: string, label: string): ReplyField => ({ label, kind, options: Object.entries(factOptionLabels(key, "vi") ?? {}).map(([value, l]) => ({ value, label: l })) });

  it("reads amounts the way people type them and refuses shorthand", () => {
    expect(parseAmount("15.000.000", false)).toBe(15_000_000);
    expect(parseAmount("15,000,000 đ", false)).toBe(15_000_000);
    expect(parseAmount("15 000 000", false)).toBe(15_000_000);
    expect(parseAmount("74,6", true)).toBe(74.6);
    for (const bad of ["15 triệu", "15tr", "1.5", "-3", "", "15.00.000"]) expect(parseAmount(bad, false), bad).toBeNull();
  });

  it("describes values with locked labels, never stored keys", () => {
    const pets = field("pet_policy", "enum", "Thú cưng");
    const key = pets.options[0]!.value;
    expect(describeReplyValue(pets, parseReplyValue(pets, key, []), "vi")).toBe(pets.options[0]!.label);
    const util = field("utilities", "enum_set", "Tiện ích");
    expect(parseReplyValue(util, "", [])).toBeNull();
    expect(describeReplyValue(util, [util.options[0]!.value], "vi")).toBe(util.options[0]!.label);
    expect(describeReplyValue({ label: "", kind: "date", options: [] }, "2027-01-05", "vi")).toBe("05/01/2027");
  });

  it("maps server errors to owner copy", () => {
    expect(replyErrorKey("stale_dossier_version")).toBe("error_version_conflict");
    expect(replyErrorKey("stale_fact")).toBe("error_version_conflict");
    expect(replyErrorKey("confirmation_mismatch")).toBe("error_version_conflict");
    expect(replyErrorKey("question_already_closed")).toBe("error_already_answered");
    expect(replyErrorKey("invalid_fact_value")).toBe("error_invalid_value");
    expect(replyErrorKey("invalid_origin")).toBeNull();
    expect(replyErrorKey(undefined)).toBeNull();
  });

  it.each([["pet_policy", "enum"], ["utilities", "enum_set"], ["management_fee_vnd", "money_vnd"], ["taxes_and_fees_included", "boolean"]])("shows no raw English or keys in Vietnamese (%s)", (key, kind) => {
    const copy = getCopy("vi");
    const f = field(key, kind, "Mục hỏi");
    const html = renderToStaticMarkup(
      createElement(OwnerReplyForm, {
        questionId: "q1", locale: "vi", listingTitle: "Zurich 3", questionText: "Câu hỏi", field: f, fieldLabel: f.label, askerCountLabel: null, dossierVersion: 1, currentFactId: null, canPublish: true, back: { href: "/account", label: "Về" },
        copy: copy.owner_qa, errors: { unknown: copy.common.unknown_error, network: copy.common.network_error, rateLimited: copy.common.rate_limited },
      }),
    );
    expect(text(html)).not.toMatch(/\b(Confirmed|Excluded|Unknown|Select|Yes|No|Publish|Dismiss|Reply)\b|--/);
    // Some labels are the same word in both languages ("Internet").
    for (const o of f.options.filter((x) => x.label !== x.value)) expect(text(html)).not.toMatch(new RegExp(`\\b${o.value}\\b`));
    // Private is the safe default.
    expect(html.indexOf("checked")).toBeGreaterThan(-1);
    expect(html).toMatch(new RegExp(`checked=""[^>]*/><span>${copy.owner_qa.publish_option_private}`));
  });
});
