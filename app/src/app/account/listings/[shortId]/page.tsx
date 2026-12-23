import type { Metadata } from "next";
import { notFound, redirect } from "next/navigation";
import { AccountShell } from "@/components/account/AccountShell";
import { ManageListing } from "@/components/account/ManageListing";
import { EDITABLE_ENUMS, loadManagedListing } from "@/lib/account/listings";
import { getManageCopy } from "@/lib/account/manage-copy";
import { getListingPageConfig } from "@/lib/listings/config";
import { fieldLabel, getCopy, resolveLocale } from "@/lib/listings/copy";
import { factOptionLabels } from "@/lib/listings/view-model";
import { localizedPath } from "@/lib/site/locale";
import { privateMetadata, requireSession } from "../../_page";

export const dynamic = "force-dynamic";

type PageProps = {
  params: Promise<{ shortId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

export async function generateMetadata({ searchParams }: PageProps): Promise<Metadata> {
  const locale = resolveLocale((await searchParams).lang);
  return privateMetadata(getManageCopy(locale).page_title, locale);
}

/**
 * Managing one listing. PostgreSQL decides from the session who may see it; for everybody
 * else it does not exist.
 */
export default async function ManageListingPage({ params, searchParams }: PageProps) {
  const [{ shortId }, sp] = await Promise.all([params, searchParams]);
  const locale = resolveLocale(sp.lang);
  const path = `/account/listings/${encodeURIComponent(shortId)}`;
  const session = await requireSession(path, locale);
  const listing = await loadManagedListing(session.sessionToken, shortId);
  if (!listing) notFound();
  // An ID from before the link was replaced.
  if (listing.short_id !== shortId) redirect(localizedPath(`/account/listings/${listing.short_id}`, locale));

  const copy = getCopy(locale);
  const { questions, ...rest } = listing;
  const options = Object.fromEntries(EDITABLE_ENUMS.map((key) => [
    key, Object.entries(factOptionLabels(key, locale) ?? {}).map(([value, label]) => ({ value, label })),
  ])) as Parameters<typeof ManageListing>[0]["options"];
  return (
    <AccountShell locale={locale} localeHref={(target) => localizedPath(path, target)}>
      <ManageListing
        listing={rest}
        questions={(questions ?? []).map((q) => ({
          id: q.question_id,
          topic: q.field_key ? fieldLabel(q.field_key, locale) : null,
          text: q.question_text,
          count: q.asker_count,
        }))}
        options={options}
        shareUrl={listing.share_path ? `${getListingPageConfig().appOrigin}${localizedPath(listing.share_path, locale)}` : null}
        arrived={sp.done === "link" || sp.done === "relist" ? sp.done : null}
        locale={locale}
        copy={getManageCopy(locale)}
        common={{
          cancel: copy.common.cancel, copied: copy.common.copied, unknown: copy.common.unknown_error,
          network: copy.common.network_error, rateLimited: copy.common.rate_limited,
        }}
      />
    </AccountShell>
  );
}
