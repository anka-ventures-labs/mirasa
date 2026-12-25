/**
 * "Mira doesn't guess": one question the listing answers and one it cannot. The locked
 * example wording is used only while it is true of the featured home; if its facts change,
 * the example is taken from Mira's own answers instead of going stale, or from a question
 * this owner has really left open.
 */
import { MiraAvatar } from "@/components/tour/MiraChat";
import { fieldApplies, type CopyDictionary } from "@/lib/listings/copy";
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
  const openQuestion = (): Exchange | null => {
    const open = Object.entries(copy.listing.ask_owner.prefill_questions).find(([key]) => fieldApplies(key, dossier!.property_type) && state(key) === "unknown");
    return open ? { question: open[1], answer: P.example_unknown_a, known: false } : null;
  };
  const confirmed = !dossier || state("taxes_and_fees_included") === "excluded" ? { question: P.example_confirmed_q, answer: P.example_confirmed_a, known: true } : fromChip(true);
  const unknown = !dossier || state("management_fee_vnd") === "unknown" ? { question: P.example_unknown_q, answer: P.example_unknown_a, known: false } : (fromChip(false) ?? openQuestion());
  return [confirmed, unknown].filter((e): e is Exchange => e !== null);
}

export function MiraProof({ copy, chips, dossier, askHref }: { copy: CopyDictionary; chips: QuickChip[]; dossier: ListingV1 | null; askHref: string }) {
  const P = copy.landing.mira_proof;
  return (
    <section id="mira" aria-labelledby="mira-title" className="scroll-mt-10 grid gap-x-12 gap-y-6 rounded-xl border border-line p-5 sm:p-8 lg:grid-cols-2 lg:items-center" data-testid="mira-proof">
      <div>
        <h2 id="mira-title" className="text-[1.375rem] leading-tight font-bold sm:text-2xl">{P.heading}</h2>
        <p className="mt-2 max-w-[52ch] leading-relaxed text-ink-2">{P.subtitle}</p>
      </div>
      <dl className="space-y-4">
        {proofExchanges(copy, chips, dossier).map((e) => (
          <div key={e.question} className="flex flex-col gap-2">
            <dt className="ml-auto max-w-[85%] rounded-2xl rounded-br-md bg-walnut px-4 py-2.5 text-paper">{e.question}</dt>
            <dd className="flex max-w-[90%] items-end gap-2 self-start">
              <MiraAvatar />
              <div className="rounded-2xl rounded-bl-md bg-paper-3 px-4 py-2.5">
              <p>{e.answer}</p>
              {!e.known && dossier ? <a href={askHref} className="text-link text-[15px]">{P.example_ask_cta}</a> : null}
              </div>
            </dd>
          </div>
        ))}
      </dl>
    </section>
  );
}
