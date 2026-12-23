import type { Metadata } from "next";
import { LegalPage } from "@/components/site/LegalPage";
import { getCopy, resolveLocale } from "@/lib/listings/copy";
import { localizedPath } from "@/lib/site/locale";

type Props = { searchParams: Promise<Record<string, string | string[] | undefined>> };

const PATH = "/privacy";

export async function generateMetadata({ searchParams }: Props): Promise<Metadata> {
  const locale = resolveLocale((await searchParams).lang);
  const copy = getCopy(locale);
  return {
    title: `${copy.legal.privacy.title} | ${copy.common.brand}`,
    description: copy.legal.privacy.subtitle,
    alternates: { canonical: localizedPath(PATH, locale), languages: { vi: PATH, en: localizedPath(PATH, "en") } },
  };
}

export default async function PrivacyPage({ searchParams }: Props) {
  const locale = resolveLocale((await searchParams).lang);
  return <LegalPage doc="privacy" path={PATH} locale={locale} copy={getCopy(locale)} />;
}
