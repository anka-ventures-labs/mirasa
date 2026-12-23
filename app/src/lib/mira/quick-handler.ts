import { NextResponse } from "next/server";
import { z } from "zod";
import { loadPublishedListing, postgresListingSource } from "@/lib/listings/loader";
import {
  checkRateLimit,
  RATE_LIMIT_RULES,
  type RateLimitExecutor,
} from "@/lib/ratelimit";
import { extractTrustedClientIp } from "@/lib/security/verify";
import { getLocaleCopy } from "./contracts";
import { matchQuickQuestion } from "./quick-match";
import type { ListingDossierV1, Locale } from "./types";

export const quickQuestionRequestSchema = z
  .object({
    slug: z
      .string()
      .trim()
      .regex(/^[a-z0-9][a-z0-9-]{2,62}$/, "Invalid listing slug"),
    text: z.string().trim().min(1).max(500),
    locale: z.enum(["vi", "en"]).optional(),
    visitor_id: z.string().uuid().optional(),
  })
  .strict();

export type DossierLoader = (slug: string) => Promise<ListingDossierV1 | null>;

export interface QuickRouteOptions {
  loadDossierBySlug?: DossierLoader;
  rateLimitExecutor?: RateLimitExecutor;
  rateLimitSecret?: string;
}

/**
 * Reads ONLY from `public_listings_view` — never touches `listing_private` or drafts (§3.4.4).
 */
export async function loadPublicDossierFromDb(
  slug: string,
): Promise<ListingDossierV1 | null> {
  const listing = await loadPublishedListing(slug, postgresListingSource);
  return listing ? listing.dossier as unknown as ListingDossierV1 : null;
}

export async function handleMiraQuickPost(
  request: Request,
  options: QuickRouteOptions = {},
): Promise<NextResponse> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "invalid_json" },
      { status: 400, headers: { "Cache-Control": "no-store" } },
    );
  }

  const parsed = quickQuestionRequestSchema.safeParse(rawBody);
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

  const { slug, text, locale } = parsed.data;
  const effectiveLocale: Locale = locale ?? "vi";
  const clientIp = extractTrustedClientIp(request);
  const rateLimitId = clientIp;

  const rl = await checkRateLimit({
    rule: RATE_LIMIT_RULES.mira_quick,
    identifier: rateLimitId,
    executor: options.rateLimitExecutor,
    secret: options.rateLimitSecret,
  });

  if (!rl.allowed) {
    const copy = getLocaleCopy(effectiveLocale);
    return NextResponse.json(
      {
        ok: false,
        error: "rate_limited",
        message: copy.common.rate_limited,
      },
      { status: 429, headers: { "Cache-Control": "no-store" } },
    );
  }

  const loader = options.loadDossierBySlug ?? loadPublicDossierFromDb;
  const dossier = await loader(slug);
  if (!dossier) {
    return NextResponse.json(
      { ok: false, error: "listing_not_found" },
      { status: 404, headers: { "Cache-Control": "no-store" } },
    );
  }

  const result = matchQuickQuestion(dossier, text, { locale });

  return NextResponse.json(
    {
      ok: true,
      ...result,
    },
    { status: 200, headers: { "Cache-Control": "no-store" } },
  );
}
