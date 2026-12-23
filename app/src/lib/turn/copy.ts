import copyJson from "../../../../contracts/copy.json";
import type { Locale } from "@/lib/mira/types";

interface MiraCopyBlock {
  readonly status_checking: string;
  readonly quota: {
    readonly remaining_badge: string;
    readonly free_quick_note: string;
    readonly limit_reached_title: string;
    readonly limit_reached_body: string;
    readonly resting_title: string;
    readonly resting_body: string;
  };
  readonly responses: {
    readonly confirmed_prefix: string;
    readonly excluded_prefix: string;
    readonly unknown_recorded: string;
    readonly unknown_not_recorded: string;
    readonly withheld_notice: string;
    readonly fallback_honest: string;
    readonly owner_replied_banner: string;
    readonly room_jumped: string;
    readonly photo_opened: string;
    readonly lead_form_offered: string;
    readonly legal_tax_decline: string;
    readonly move_in_calc_summary: string;
  };
}

interface FullLocaleCopyEntry {
  readonly common: Record<string, string>;
  readonly mira: MiraCopyBlock;
}

const LOCALES = copyJson.locales as unknown as Record<Locale, FullLocaleCopyEntry>;

export function getTurnCopy(locale: Locale = "vi"): MiraCopyBlock {
  return (LOCALES[locale] ?? LOCALES.vi).mira;
}

/**
 * Locked checked honest fallback from `contracts/copy.json` (§5.3.3, I2, I3).
 * Never states facts and never charges a message.
 */
export function getCheckedFallback(locale: Locale = "vi"): string {
  return getTurnCopy(locale).responses.fallback_honest;
}

/**
 * Locked daily-budget "resting" notice from `contracts/copy.json` (§4.8).
 */
export function getBudgetRestingNotice(locale: Locale = "vi"): string {
  const { resting_title, resting_body } = getTurnCopy(locale).quota;
  return `${resting_title}. ${resting_body}`;
}

/**
 * Locked 10-message quota exhausted notice from `contracts/copy.json` (§4.8).
 */
export function getQuotaExhaustedNotice(locale: Locale = "vi"): string {
  const { limit_reached_title, limit_reached_body } = getTurnCopy(locale).quota;
  return `${limit_reached_title}. ${limit_reached_body}`;
}
