/**
 * Fixture-mode placeholder media (`/p/_fixture/media/tours/<listing>/<sha>/…`).
 *
 * The contract fixtures reference bundle files that do not exist off-box. With
 * `MIRASA_FIXTURE_MODE=1` (never in production) photos, poster and og image resolve
 * here to neutral SVG placards labelled from the fixture, so the page can be reviewed
 * and tested without MinIO. Everything else, and every request outside fixture mode,
 * is a 404. `_fixture` can never be a real slug (slugs are `[a-z0-9-]`).
 */
import { isFixtureMode } from "@/lib/listings/config";
import { FIXTURE_SLUGS, fixtureListingSource } from "@/lib/listings/loader";
import { listingV1 } from "@/lib/listings/schema";

type Ctx = { params: Promise<{ slug: string; path: string[] }> };

function xml(text: string): string {
  return text.replace(/[<>&"']/g, (c) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[c]!);
}

function placard(label: string, sub: string, w: number, h: number, hue: number): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="hsl(${hue} 18% 78%)"/><stop offset="1" stop-color="hsl(${hue + 20} 14% 58%)"/></linearGradient>
<pattern id="p" width="80" height="80" patternUnits="userSpaceOnUse"><path d="M80 0H0V80" fill="none" stroke="#ffffff" stroke-opacity=".18"/></pattern></defs>
<rect width="100%" height="100%" fill="url(#g)"/><rect width="100%" height="100%" fill="url(#p)"/>
<path d="M${w * 0.18} ${h * 0.78}V${h * 0.3}L${w * 0.5} ${h * 0.16}L${w * 0.82} ${h * 0.3}V${h * 0.78}Z" fill="none" stroke="#ffffff" stroke-opacity=".45" stroke-width="3"/>
<text x="50%" y="${h * 0.42}" text-anchor="middle" font-family="Georgia, serif" font-size="${Math.round(h * 0.07)}" fill="#1d1b18" fill-opacity=".8">${xml(label)}</text>
<text x="50%" y="${h * 0.5}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="${Math.round(h * 0.03)}" letter-spacing="4" fill="#1d1b18" fill-opacity=".55">${xml(sub)}</text>
</svg>`;
}

export async function GET(_req: Request, ctx: Ctx): Promise<Response> {
  const { slug, path } = await ctx.params;
  const notFound = () => new Response("Not found", { status: 404, headers: { "Cache-Control": "no-store" } });
  if (slug !== "_fixture" || !isFixtureMode()) return notFound();
  const [root, listingKey, bundle, ...rest] = path;
  if (root !== "tours" || !listingKey || !bundle) return notFound();

  let dossier = null;
  for (const s of FIXTURE_SLUGS) {
    const rec = await fixtureListingSource.findPublishedBySlug(s);
    const parsed = listingV1.safeParse(rec?.dossier);
    if (parsed.success && parsed.data.listing_key === listingKey && parsed.data.tour?.bundle_sha256 === bundle) {
      dossier = parsed.data;
      break;
    }
  }
  if (!dossier) return notFound();

  const file = rest.join("/");
  const title = dossier.title?.vi ?? dossier.slug;
  let svg: string | null = null;
  if (file === "poster.jpg") svg = placard(title, "MIRASA · POSTER", 1600, 900, 30);
  else if (file === "og.jpg") svg = placard(title, "MIRASA", 1200, 630, 30);
  else {
    const media = dossier.media.find((m) => m.media_category === "Photo" && m.path === file);
    if (media) {
      const hue = (media.order * 37) % 360;
      svg = placard(media.short_description_vi ?? media.short_description ?? "", `PREVIEW · ${String(media.order).padStart(2, "0")}`, media.image_width ?? 1600, media.image_height ?? 1200, hue);
    }
  }
  if (!svg) return notFound();
  return new Response(svg, {
    status: 200,
    headers: {
      "Content-Type": "image/svg+xml; charset=utf-8",
      "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'",
      "Cache-Control": "public, max-age=300",
      "X-Content-Type-Options": "nosniff",
    },
  });
}
