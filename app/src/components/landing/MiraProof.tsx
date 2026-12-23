/**
 * "Mira doesn't guess": one question the listing answers and one it cannot. The locked
 * example wording is used only while it is true of the featured home; if its facts change,
 * the example is taken from Mira's own answers instead of going stale.
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import type { QuickChip } from "@/lib/listings/quick";
import type { ListingV1 } from "@/lib/listings/schema";

type Exchange = { question: string; answer: string; known: boolean };

export function proofExchanges(copy: CopyDictionary, chips: QuickChip[], dossier: ListingV1 | null): Exchange[] {
  const P = copy.landing.mira_proof;
  const state = (key: string) => dossier?.fields[key]?.state ?? "unknown";
  const fromChip = (known: boolean): Exchange | null => {
    const chip = chips.find((c) => (c.answers[0]?.state === "unknown") !== known);
    return chip ? { question: chip.label, answer: chip.answers[0]!.text, known } : null;
  };
  const confirmed = !dossier || state("taxes_and_fees_included") === "excluded" ? { question: P.example_confirmed_q, answer: P.example_confirmed_a, known: true } : fromChip(true);
  const unknown = !dossier || state("management_fee_vnd") === "unknown" ? { question: P.example_unknown_q, answer: P.example_unknown_a, known: false } : fromChip(false);
  return [confirmed, unknown].filter((e): e is Exchange => e !== null);
}

export function MiraProof({ copy, chips, dossier, askHref }: { copy: CopyDictionary; chips: QuickChip[]; dossier: ListingV1 | null; askHref: string }) {
  const P = copy.landing.mira_proof;
  return (
    <section id="mira" aria-labelledby="mira-title" className="scroll-mt-10 grid gap-x-16 gap-y-7 lg:grid-cols-2 lg:items-center" data-testid="mira-proof">
      <div>
        <h2 id="mira-title" className="font-display text-3xl leading-tight font-semibold sm:text-4xl">{P.heading}</h2>
        <p className="mt-3 max-w-[52ch] text-[17px] leading-relaxed text-ink-2">{P.subtitle}</p>
      </div>
      <dl className="space-y-6">
        {proofExchanges(copy, chips, dossier).map((e) => (
          <div key={e.question} className="flex flex-col gap-2">
            <dt className="ml-auto max-w-[85%] rounded-xl rounded-br-sm bg-ink px-4 py-2.5 text-paper">{e.question}</dt>
            <dd className="max-w-[85%] self-start rounded-xl rounded-bl-sm border border-line bg-paper-2 px-4 py-2.5">
              <p>{e.answer}</p>
              {!e.known && dossier ? <a href={askHref} className="text-link text-[15px]">{P.example_ask_cta}</a> : null}
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
