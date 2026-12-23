/**
 * "My properties" and "Recent leads" on `/account`. Pure render of the
 * session-scoped rows in `GET /api/account/summary` (migration 012). Lead rows
 * carry no contact fields; the detail page re-checks ownership.
 */
import type {
  AccountSummary,
  LeadIntent,
  OwnedListingWire,
  RecentLeadWire,
} from "@/lib/listings/client-api";
import { ShareButton } from "@/components/listing/ShareButton";
import { hasExpired, stateBadge, type StateBadge, questionsToAnswer } from "@/lib/account/listing-state";
import { getManageCopy } from "@/lib/account/manage-copy";
import type { CopyDictionary } from "@/lib/listings/copy";
import { formatMoneyCompact } from "@/lib/listings/format";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";

export type OwnerDashboardCopy = {
  dashboard: CopyDictionary["auth_account"]["dashboard"];
  intents: Record<LeadIntent, string>;
  priceSuffixMonthly: string;
  createCta: string;
  createBody: string;
  listingCta: string;
  /** Confirmation after copying a listing link. */
  copied?: string;
  /** Public origin for copied links, e.g. `https://mirasa.example`. */
  origin?: string;
};

const TIME_ZONE = "Asia/Ho_Chi_Minh";

const BADGE_TONE: Record<StateBadge["tone"], string> = {
  ok: "border-ok/25 bg-ok/10 text-ok",
  warn: "border-warn/25 bg-warn/10 text-warn",
  quiet: "border-line bg-paper-2 text-ink-2",
};

const PRIMARY_BTN = "btn btn-primary";
const SECONDARY_BTN = "btn btn-secondary";

export function withLang(path: string, locale: Locale): string {
  return locale === "en" ? `${path}?lang=en` : path;
}

export function formatDate(value: string, locale: Locale, withTime: boolean): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "";
  return new Intl.DateTimeFormat(locale === "vi" ? "vi-VN" : "en-US", {
    timeZone: TIME_ZONE,
    day: "numeric",
    month: "short",
    year: "numeric",
    ...(withTime ? { hour: "2-digit", minute: "2-digit" } : {}),
  }).format(date);
}

export function Badge({ badge, testId }: { badge: StateBadge; testId?: string }) {
  return (
    <span className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[13px] font-semibold ${BADGE_TONE[badge.tone]}`} data-testid={testId}>
      {badge.label}
    </span>
  );
}

export const manageHref = (shortId: string, locale: Locale) => withLang(`/account/listings/${shortId}`, locale);

export function OwnerDashboard({
  summary,
  locale,
  createHref,
  listingHref,
  copy,
}: {
  summary: Pick<AccountSummary, "owner_dashboard" | "owned_listings" | "recent_leads">;
  locale: Locale;
  createHref: string;
  listingHref: string | null;
  copy: OwnerDashboardCopy;
}) {
  const d = copy.dashboard;
  if (summary.owner_dashboard === "unavailable") {
    return (
      <section className="mt-12 border-l-[3px] border-warn pl-5" aria-labelledby="acct-props" data-testid="account-properties">
        <h2 id="acct-props" className="font-display text-2xl font-semibold">{d.properties_title}</h2>
        <p className="mt-1.5 text-sm leading-relaxed text-ink-2" role="status" data-testid="account-properties-unavailable">
          {d.properties_unavailable}
        </p>
        <div className="mt-5">
          <a href={createHref} className={PRIMARY_BTN} data-testid="account-create">{copy.createCta}</a>
        </div>
      </section>
    );
  }
  return (
    <>
      <PropertiesSection
        listings={summary.owned_listings}
        locale={locale}
        createHref={createHref}
        listingHref={listingHref}
        copy={copy}
      />
      <LeadsSection leads={summary.recent_leads} locale={locale} copy={copy} />
    </>
  );
}

function SectionHeader({ id, title, subtitle, count }: { id: string; title: string; subtitle: string; count: number | null }) {
  return (
    <div className="min-w-0">
      <h2 id={id} className="font-display text-2xl font-semibold">
        {title}
        {count ? <span className="text-ink-3 tabular-nums"> ({count})</span> : null}
      </h2>
      <p className="mt-1 text-ink-2">{subtitle}</p>
    </div>
  );
}

function PropertiesSection({
  listings,
  locale,
  createHref,
  listingHref,
  copy,
}: {
  listings: OwnedListingWire[];
  locale: Locale;
  createHref: string;
  listingHref: string | null;
  copy: OwnerDashboardCopy;
}) {
  const d = copy.dashboard;
  return (
    <section className="mt-12" aria-labelledby="acct-props" data-testid="account-properties">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <SectionHeader id="acct-props" title={d.properties_title} subtitle={d.properties_subtitle} count={listings.length} />
        {listings.length > 0 ? (
          <a
            href={createHref}
            className="btn btn-secondary shrink-0"
            data-testid="account-create"
          >
            {d.add_property_cta}
          </a>
        ) : null}
      </div>

      {listings.length === 0 ? (
        <div className="mt-4 rounded-xl bg-paper-3 p-5 sm:p-6" data-testid="account-properties-empty">
          <p className="font-display text-[17px] font-semibold">{d.properties_empty_title}</p>
          <p className="mt-1 leading-relaxed text-ink-2">{d.properties_empty_body}</p>
          <div className="mt-4 flex flex-wrap gap-2.5">
            <a href={createHref} className={PRIMARY_BTN} data-testid="account-create">{d.properties_empty_cta}</a>
            {listingHref ? <a href={listingHref} className={SECONDARY_BTN} data-testid="account-listing">{copy.listingCta}</a> : null}
          </div>
          <p className="mt-3 text-sm text-ink-2">{copy.createBody}</p>
        </div>
      ) : (
        <ul className="mt-5 grid gap-3" data-testid="account-properties-list">
          {listings.map((listing) => (
            <PropertyCard key={listing.id} listing={listing} locale={locale} copy={copy} />
          ))}
        </ul>
      )}
    </section>
  );
}

function PropertyCard({ listing, locale, copy }: { listing: OwnedListingWire; locale: Locale; copy: OwnerDashboardCopy }) {
  const d = copy.dashboard;
  const price =
    listing.list_price !== null && listing.list_price > 0
      ? formatMoneyCompact(listing.list_price, listing.list_price_currency, locale)
      : null;
  const monthly = listing.list_price_frequency === "Monthly";
  const updated = formatDate(listing.modification_timestamp, locale, false);
  const M = getManageCopy(locale);
  const badge = stateBadge({ ...listing, expired: hasExpired(listing) }, M);
  const hasOpenQuestions = questionsToAnswer(listing) > 0;

  return (
    <li
      className="rounded-xl border border-line bg-paper p-4 sm:p-5"
      data-testid="account-property"
      data-slug={listing.slug}
    >
      <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <Badge badge={badge} testId="account-property-status" />
          <h3 className="mt-2 font-display text-[17px] leading-snug font-semibold break-words text-ink">{listing.title}</h3>
          {updated ? <p className="mt-0.5 text-sm text-ink-3">{interpolate(d.updated_label, { date: updated })}</p> : null}
        </div>
        {price ? (
          <p className="shrink-0 text-right font-display text-xl leading-none font-semibold text-ink" data-testid="account-property-price">
            {price}
            {monthly ? <span className="ml-0.5 text-sm font-medium text-ink-2">{copy.priceSuffixMonthly}</span> : null}
          </p>
        ) : null}
      </div>

      <p className="mt-4 flex flex-wrap gap-x-5 gap-y-2 text-[15px] text-ink-2">
        <span data-testid="account-property-leads">{d.leads_stat_label}: <strong className="text-ink tabular-nums">{listing.lead_count}</strong></span>
        {hasOpenQuestions ? (
          <a href={`${manageHref(listing.short_id, locale)}#questions`} className="focus-ring rounded-md bg-lamp/60 px-2 font-semibold text-ink underline decoration-accent/40 underline-offset-4 ring-1 ring-accent/25 hover:decoration-current" data-testid="account-property-questions">
            {d.open_questions_stat_label}: <strong className="tabular-nums">{listing.open_question_count}</strong>
          </a>
        ) : (
          <span data-testid="account-property-questions">{d.open_questions_stat_label}: <strong className="text-ink tabular-nums">{listing.open_question_count}</strong></span>
        )}
      </p>
      <div className="mt-4 flex flex-wrap gap-2.5">
        <a href={manageHref(listing.short_id, locale)} className={PRIMARY_BTN} data-testid="account-property-manage">{M.manage_cta}<span className="sr-only">: {listing.title}</span></a>
        {listing.reachable ? <>
          <a href={withLang(`/p/${encodeURIComponent(listing.slug)}`, locale)} className={SECONDARY_BTN} data-testid="account-property-link">{d.view_listing_cta}</a>
          {copy.origin && copy.copied ? (
            <ShareButton url={`${copy.origin}${withLang(`/p/${encodeURIComponent(listing.slug)}`, locale)}`} title={listing.title} label={d.copy_listing_link_cta} copiedLabel={copy.copied} />
          ) : null}
        </> : null}
      </div>
    </li>
  );
}

function LeadsSection({ leads, locale, copy }: { leads: RecentLeadWire[]; locale: Locale; copy: OwnerDashboardCopy }) {
  const d = copy.dashboard;
  return (
    <section className="mt-12" aria-labelledby="acct-leads" data-testid="account-leads">
      <SectionHeader id="acct-leads" title={d.leads_title} subtitle={d.leads_subtitle} count={leads.length} />
      {leads.length === 0 ? (
        <div className="mt-4 rounded-xl bg-paper-3 p-5 sm:p-6" data-testid="account-leads-empty">
          <p className="font-display text-[17px] font-semibold">{d.leads_empty_title}</p>
          <p className="mt-1 leading-relaxed text-ink-2">{d.leads_empty_body}</p>
        </div>
      ) : (
        <ul className="mt-4 divide-y divide-line border-y border-line" data-testid="account-leads-list">
          {leads.map((lead) => (
            <li key={lead.id}>
              <a
                href={withLang(`/account/leads/${encodeURIComponent(lead.id)}`, locale)}
                className="flex min-h-16 flex-wrap items-center justify-between gap-x-6 gap-y-1 py-3 hover:bg-paper-3 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-accent"
                data-testid="account-lead"
              >
                <span className="min-w-0 flex-1 basis-56">
                  <span className="block truncate font-semibold">{lead.name}</span>
                  <span className="block truncate text-[15px] text-ink-2">
                    {lead.intent ? <span data-testid="account-lead-intent">{copy.intents[lead.intent]}, </span> : null}
                    {lead.listing_title}
                  </span>
                </span>
                <time dateTime={lead.created_at} className="text-[15px] text-ink-2 tabular-nums">{formatDate(lead.created_at, locale, true)}</time>
                <span className="font-semibold text-accent">{d.lead_open_cta}</span>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
