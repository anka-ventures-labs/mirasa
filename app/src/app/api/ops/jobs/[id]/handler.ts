import type { NextResponse } from "next/server";
import type { Pool } from "pg";
import {
  authorizeOpsRequest,
  type OpsAuditInput,
  type OpsTokenLookup,
} from "@/lib/ops/auth";
import {
  isValidUuid,
  opsJson,
  resolveOpsPool,
  writeOpsAudit,
} from "../shared";

export interface OpsJobDetailDeps {
  lookupToken?: OpsTokenLookup;
  pool?: Pool;
  recordAudit?: (input: OpsAuditInput) => Promise<void>;
}

function toIso(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  return value instanceof Date ? value.toISOString() : String(value);
}

/**
 * `GET /api/ops/jobs/[id]` (`ops.queue.read`, §7.4):
 * Returns scoped job detail, frozen `mirasa.intake/1` bundle, private media
 * inventory (without signed URLs), immutable job events, listing/bundle history,
 * account credit snapshot, and referral history.
 */
export async function handleOpsJobDetailGet(
  request: Request,
  jobId: string,
  deps: OpsJobDetailDeps = {},
): Promise<NextResponse> {
  const auth = await authorizeOpsRequest(request, {
    requiredCapability: "ops.queue.read",
    lookupToken: deps.lookupToken,
  });
  if (!auth.ok) {
    return auth.response;
  }

  if (!isValidUuid(jobId)) {
    return opsJson({ ok: false, error: "invalid_job_id" }, 400);
  }

  const pool = resolveOpsPool(deps.pool);
  if (!pool) {
    return opsJson({ ok: false, error: "database_unconfigured" }, 503);
  }

  const jobRes = await pool.query<{
    id: string;
    draft_id: string;
    account_id: string;
    listing_id: string | null;
    status: string;
    operator: string | null;
    revision: number;
    entitlement_hold_id: string;
    frozen_bundle_json: Record<string, unknown>;
    frozen_bundle_sha256: string;
    rights_attested_at: Date | string;
    state_reason: string | null;
    accepted_at: Date | string | null;
    published_at: Date | string | null;
    closed_at: Date | string | null;
    created_at: Date | string;
    updated_at: Date | string;
  }>(
    `SELECT
       id,
       draft_id,
       account_id,
       listing_id,
       status,
       operator,
       revision,
       entitlement_hold_id,
       CASE WHEN EXISTS (SELECT 1 FROM public.expired_drafts_v e WHERE e.draft_id = tour_jobs.draft_id AND e.class = 'R2')
            THEN '{}'::jsonb ELSE frozen_bundle_json END AS frozen_bundle_json,
       frozen_bundle_sha256,
       rights_attested_at,
       state_reason,
       accepted_at,
       published_at,
       closed_at,
       created_at,
       updated_at
     FROM public.tour_jobs
     WHERE id = $1::uuid
     LIMIT 1`,
    [jobId],
  );

  const job = jobRes.rows[0];
  if (!job) {
    return opsJson({ ok: false, error: "job_not_found" }, 404);
  }

  const [
    accountRes,
    balancesRes,
    mediaRes,
    eventsRes,
    refSummaryRes,
    referredByRes,
    referralsAsReferrerRes,
    listingRes,
    bundlesRes,
  ] = await Promise.all([
    pool.query<{
      id: string;
      role: string;
      lister_kind: string | null;
      locale: string;
      status: string;
      grant_status: string | null;
      verified_via: string | null;
      verified_at: Date | string | null;
      created_at: Date | string;
    }>(
      `SELECT id, role, lister_kind, locale, status, grant_status, verified_via, verified_at, created_at
         FROM public.accounts
        WHERE id = $1::uuid
        LIMIT 1`,
      [job.account_id],
    ),
    pool.query<{
      kind: string;
      available: number;
      reserved: number;
      consumed: number;
    }>(
      `SELECT kind, available, reserved, consumed
         FROM public.entitlement_balances_get($1::uuid)`,
      [job.account_id],
    ),
    pool.query<{
      id: string;
      kind: string;
      s3_key: string;
      declared_mime: string | null;
      detected_mime: string | null;
      size_bytes: string | number;
      sha256: string | null;
      status: string;
      created_at: Date | string;
      completed_at: Date | string | null;
    }>(
      `SELECT id, kind, s3_key, declared_mime, detected_mime, size_bytes, sha256, status, created_at, completed_at
         FROM public.media_assets
        WHERE draft_id = $1::uuid AND deleted_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM public.expired_drafts_v WHERE draft_id = $1::uuid)
        ORDER BY created_at ASC, id ASC`,
      [job.draft_id],
    ),
    pool.query<{
      id: string | number;
      from_status: string | null;
      to_status: string;
      actor_type: string;
      actor_id: string;
      revision: number;
      note: string | null;
      created_at: Date | string;
    }>(
      `SELECT id, from_status, to_status, actor_type, actor_id, revision, note, created_at
         FROM public.tour_job_events
        WHERE job_id = $1::uuid
        ORDER BY id ASC`,
      [job.id],
    ),
    pool.query<{
      referral_code: string | null;
      referred_count: number;
      rewarded_count: number;
      in_review_count: number;
      tour_credits_earned: number;
    }>(
      `SELECT referral_code, referred_count, rewarded_count, in_review_count, tour_credits_earned
         FROM public.referral_summary_get($1::uuid)`,
      [job.account_id],
    ),
    pool.query<{
      referrer_id: string;
      code: string;
      status: string;
      hold_reason: string | null;
      created_at: Date | string;
      rewarded_at: Date | string | null;
      decided_at: Date | string | null;
      decided_by: string | null;
    }>(
      `SELECT referrer_id, code, status, hold_reason, created_at, rewarded_at, decided_at, decided_by
         FROM public.referrals
        WHERE referee_id = $1::uuid
        LIMIT 1`,
      [job.account_id],
    ),
    pool.query<{
      referee_id: string;
      status: string;
      hold_reason: string | null;
      created_at: Date | string;
      rewarded_at: Date | string | null;
      decided_at: Date | string | null;
      decided_by: string | null;
    }>(
      `SELECT referee_id, status, hold_reason, created_at, rewarded_at, decided_at, decided_by
         FROM public.referrals
        WHERE referrer_id = $1::uuid
        ORDER BY created_at DESC
        LIMIT 25`,
      [job.account_id],
    ),
    job.listing_id
      ? pool.query<{
          id: string;
          slug: string;
          site_id: string;
          status: string;
          standard_status: string;
          title: string;
          current_bundle_id: string | null;
          dossier_version: number;
          plan_status: string;
          unit_precision: string;
          published_at: Date | string | null;
        }>(
          `SELECT id, slug, site_id, status, standard_status, title, current_bundle_id,
                  dossier_version, plan_status, unit_precision, published_at
             FROM public.listings
            WHERE id = $1::uuid
            LIMIT 1`,
          [job.listing_id],
        )
      : Promise.resolve({ rows: [] }),
    job.listing_id
      ? pool.query<{
          id: string;
          version: number;
          content_sha256: string;
          storage_prefix: string;
          publication_key: string;
          initial_bytes: string | number;
          created_at: Date | string;
        }>(
          `SELECT id, version, content_sha256, storage_prefix, publication_key, initial_bytes, created_at
             FROM public.tour_bundles
            WHERE listing_id = $1::uuid
            ORDER BY version DESC`,
          [job.listing_id],
        )
      : Promise.resolve({ rows: [] }),
  ]);

  const acct = accountRes.rows[0] ?? null;
  const refSummary = refSummaryRes.rows[0] ?? null;
  const referredBy = referredByRes.rows[0] ?? null;
  const listing = listingRes.rows[0] ?? null;

  await writeOpsAudit(
    {
      actor: auth.token.name,
      action: "ops.jobs.show",
      subjectType: "tour_job",
      subjectId: job.id,
      detail: {
        status: job.status,
        revision: Number(job.revision),
      },
    },
    { pool, recordAudit: deps.recordAudit },
  );

  return opsJson({
    ok: true,
    job: {
      id: String(job.id),
      draft_id: String(job.draft_id),
      account_id: String(job.account_id),
      listing_id: job.listing_id ? String(job.listing_id) : null,
      status: job.status,
      operator: job.operator ?? null,
      revision: Number(job.revision),
      entitlement_hold_id: String(job.entitlement_hold_id),
      frozen_bundle_sha256: job.frozen_bundle_sha256,
      rights_attested_at: toIso(job.rights_attested_at),
      state_reason: job.state_reason ?? null,
      accepted_at: toIso(job.accepted_at),
      published_at: toIso(job.published_at),
      closed_at: toIso(job.closed_at),
      created_at: toIso(job.created_at),
      updated_at: toIso(job.updated_at),
    },
    frozen_bundle: job.frozen_bundle_json,
    account: acct
      ? {
          id: String(acct.id),
          role: acct.role,
          lister_kind: acct.lister_kind,
          locale: acct.locale,
          status: acct.status,
          grant_status: acct.grant_status,
          verified_via: acct.verified_via,
          verified_at: toIso(acct.verified_at),
          created_at: toIso(acct.created_at),
          balances: balancesRes.rows.map((b) => ({
            kind: b.kind,
            available: Number(b.available),
            reserved: Number(b.reserved),
            consumed: Number(b.consumed),
          })),
        }
      : null,
    media_inventory: mediaRes.rows.map((m) => ({
      id: String(m.id),
      kind: m.kind,
      s3_key: m.s3_key,
      declared_mime: m.declared_mime,
      detected_mime: m.detected_mime,
      size_bytes: Number(m.size_bytes),
      sha256: m.sha256,
      status: m.status,
      created_at: toIso(m.created_at),
      completed_at: toIso(m.completed_at),
    })),
    events: eventsRes.rows.map((e) => ({
      id: Number(e.id),
      from_status: e.from_status,
      to_status: e.to_status,
      actor_type: e.actor_type,
      actor_id: e.actor_id,
      revision: Number(e.revision),
      note: e.note,
      created_at: toIso(e.created_at),
    })),
    referral_history: {
      summary: refSummary
        ? {
            referral_code: refSummary.referral_code,
            referred_count: Number(refSummary.referred_count),
            rewarded_count: Number(refSummary.rewarded_count),
            in_review_count: Number(refSummary.in_review_count),
            tour_credits_earned: Number(refSummary.tour_credits_earned),
          }
        : null,
      referred_by: referredBy
        ? {
            referrer_id: String(referredBy.referrer_id),
            code: referredBy.code,
            status: referredBy.status,
            hold_reason: referredBy.hold_reason,
            created_at: toIso(referredBy.created_at),
            rewarded_at: toIso(referredBy.rewarded_at),
            decided_at: toIso(referredBy.decided_at),
            decided_by: referredBy.decided_by,
          }
        : null,
      referrals_as_referrer: referralsAsReferrerRes.rows.map((r) => ({
        referee_id: String(r.referee_id),
        status: r.status,
        hold_reason: r.hold_reason,
        created_at: toIso(r.created_at),
        rewarded_at: toIso(r.rewarded_at),
        decided_at: toIso(r.decided_at),
        decided_by: r.decided_by,
      })),
    },
    listing: listing
      ? {
          id: String(listing.id),
          slug: listing.slug,
          site_id: listing.site_id,
          status: listing.status,
          standard_status: listing.standard_status,
          title: listing.title,
          current_bundle_id: listing.current_bundle_id
            ? String(listing.current_bundle_id)
            : null,
          dossier_version: Number(listing.dossier_version),
          plan_status: listing.plan_status,
          unit_precision: listing.unit_precision,
          published_at: toIso(listing.published_at),
          bundles: bundlesRes.rows.map((b) => ({
            id: String(b.id),
            version: Number(b.version),
            content_sha256: b.content_sha256,
            storage_prefix: b.storage_prefix,
            publication_key: b.publication_key,
            initial_bytes: Number(b.initial_bytes),
            created_at: toIso(b.created_at),
          })),
        }
      : null,
  });
}
