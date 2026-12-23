import type { MetadataRoute } from "next";
import { getListingPageConfig } from "@/lib/listings/config";
import { defaultListingSource, SLUG_PATTERN, type IndexableListing, type ListingSource } from "@/lib/listings/loader";

export const dynamic = "force-dynamic";

const STATIC_PATHS = ["/", "/create", "/privacy", "/terms"];

export async function buildSitemap(source: ListingSource, origin: string): Promise<MetadataRoute.Sitemap> {
  let listings: IndexableListing[] = [];
  try {
    listings = (await source.listIndexable?.()) ?? [];
  } catch (error) {
    // The static pages are still worth serving when the database is unreachable.
    console.error("[sitemap] listings unavailable", { error: error instanceof Error ? error.name : "unknown" });
  }
  const entry = (path: string, lastModified?: Date | null): MetadataRoute.Sitemap[number] => ({
    url: `${origin}${path}`,
    ...(lastModified ? { lastModified } : {}),
    alternates: { languages: { vi: `${origin}${path}`, en: `${origin}${path}?lang=en` } },
  });
  return [
    ...STATIC_PATHS.map((p) => entry(p)),
    ...listings.filter((l) => SLUG_PATTERN.test(l.slug)).map((l) => entry(`/p/${l.slug}`, l.modifiedAt)),
  ];
}

export default function sitemap(): Promise<MetadataRoute.Sitemap> {
  return buildSitemap(defaultListingSource(), getListingPageConfig().appOrigin);
}
