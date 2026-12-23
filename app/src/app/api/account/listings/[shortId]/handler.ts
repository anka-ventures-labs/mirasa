import { NextResponse } from "next/server";
import { z } from "zod";
import { resolveAuthSessionFromHeaders, type AuthSessionResolver } from "@/app/api/account/_lib/session";
import { runListingCommand } from "@/lib/account/listings";
import { VISIBILITIES } from "@/lib/account/listing-state";
import { resolveTrustedOrigins } from "@/lib/auth/better-auth";
import { checkRateLimit, RATE_LIMIT_RULES } from "@/lib/ratelimit";
import { verifyMutationOrigin } from "@/lib/security/verify";

const HEADERS = { "Cache-Control": "private, no-store", "X-Robots-Tag": "noindex, nofollow" } as const;

const revision = z.number().int().min(0).max(2_147_483_647);
const money = z.number().int().min(1).max(1_000_000_000_000);
const months = z.number().int().min(0).max(120).nullable();
const choice = z.string().min(1).max(64).nullable();
const text = z.string().trim().min(1).max(1000);

/** Typed values only. Nothing here can carry a dossier, another listing's ID or an account. */
export const listingCommandSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("transition"),
    to: z.enum(["active", "under_offer", "paused", "rented", "sold", "archived"]),
    revision,
    confirm: z.boolean().default(false),
  }).strict(),
  z.object({ action: z.literal("visibility"), visibility: z.enum(VISIBILITIES), revision }).strict(),
  z.object({
    action: z.literal("facts"),
    revision,
    patch: z.object({
      list_price: money,
      deposit_months: months,
      advance_payment_months: months,
      availability_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable(),
      furnishing_level: choice,
      pet_policy: choice,
      parking_policy: choice,
      taxes_and_fees_included: z.boolean().nullable(),
      fee_responsibility_note: z.object({ vi: text, en: text }).strict().nullable(),
    }).partial().strict(),
  }).strict(),
  z.object({ action: z.literal("renew"), revision }).strict(),
  z.object({ action: z.literal("release_hold"), revision }).strict(),
  z.object({
    action: z.literal("relist"),
    transaction_type: z.enum(["lease", "sale"]),
    title: z.string().trim().min(1).max(200),
    list_price: money,
    confirm_available: z.boolean().default(false),
  }).strict(),
]);

export interface ListingCommandOptions {
  readonly resolveSession?: AuthSessionResolver;
  readonly allowedOrigins?: readonly string[];
}

/** `POST /api/account/listings/<shortId>`: one change to one listing, as the signed-in member. */
export async function handleListingCommandPost(request: Request, shortId: string, options: ListingCommandOptions = {}): Promise<NextResponse> {
  const fail = (status: number, error: string) => NextResponse.json({ ok: false, error }, { status, headers: HEADERS });
  if (!verifyMutationOrigin(request, options.allowedOrigins ?? resolveTrustedOrigins(), { requireOriginHeader: true })) {
    return fail(403, "invalid_origin");
  }
  // Before anything about the listing, so a signed-out caller learns nothing.
  const session = await (options.resolveSession ?? resolveAuthSessionFromHeaders)(request.headers);
  if (!session) return fail(401, "signin_required");
  const limit = await checkRateLimit({ rule: RATE_LIMIT_RULES.listing_command, identifier: session.userId });
  if (!limit.allowed) return fail(429, "rate_limited");
  let body: unknown;
  try {
    const reader = request.body?.getReader();
    if (!reader) return fail(400, "invalid_json");
    const chunks: Uint8Array[] = [];
    let bytes = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.byteLength;
      if (bytes > 16 * 1024) {
        void reader.cancel().catch(() => undefined);
        return fail(413, "payload_too_large");
      }
      chunks.push(chunk.value);
    }
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return fail(400, "invalid_json");
  }
  const parsed = listingCommandSchema.safeParse(body);
  if (!parsed.success) return fail(400, "validation_error");
  try {
    const result = await runListingCommand(session.sessionToken, shortId, parsed.data);
    return result.ok ? NextResponse.json(result, { headers: HEADERS }) : fail(result.status, result.error);
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    console.error("[account] listing command failed", { action: parsed.data.action, code: typeof code === "string" ? code : "unknown" });
    return fail(503, "unavailable");
  }
}
