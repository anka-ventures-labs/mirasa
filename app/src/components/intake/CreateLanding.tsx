/**
 * `/create` broker and landlord landing (§5.4, §8.4 Slice C5). Server component:
 * the offer, the three-step concierge flow, first tour free and the referral bonus.
 * Signed out, the start button goes through `/r/<code>` (when a referral code came
 * with the visitor) or straight to sign-up, returning to `/create`. Signed in, the
 * `CreateStartPanel` island opens the draft and lists submitted jobs.
 */
import type { Locale } from "@/lib/listings/schema";
import type { CreateLandingCopy } from "./copy-slices";
import { CreateStartPanel } from "./CreateStartPanel";

export type CreateSample = { href: string; src: string; alt: string; width: number; height: number };

export function CreateLanding({
  locale,
  copy,
  signedIn,
  signInHref,
  accountHref,
  sample,
}: {
  locale: Locale;
  copy: CreateLandingCopy;
  signedIn: boolean;
  signInHref: string;
  accountHref: string;
  /** A published home to show as the example; null when none can be loaded. */
  sample: CreateSample | null;
}) {
  const L = copy.landing;
  const steps = [L.step_1, L.step_2, L.step_3];

  return (
    <div data-testid="create-landing">
      <section className={sample ? "grid items-center gap-10 lg:grid-cols-[1.1fr_1fr] lg:gap-14" : ""}>
        <div className="min-w-0">
          <h1 className="font-display text-[2.125rem] leading-[1.12] font-semibold text-balance sm:text-5xl sm:leading-[1.1]">{L.hero_title}</h1>
          <p className="mt-4 max-w-xl text-[17px] leading-relaxed text-ink-2">{L.hero_subtitle}</p>
          <p className="mt-4 font-semibold text-accent" data-testid="create-free-badge">{L.free_credit_badge}</p>
          <div className="mt-6">
            {signedIn ? (
              <CreateStartPanel locale={locale} copy={copy} accountHref={accountHref} signInHref={signInHref} />
            ) : (
              <a href={signInHref} className="btn btn-primary min-h-[3.25rem] w-full !px-6 text-[17px] sm:w-auto" data-testid="create-start">
                {L.start_cta}
              </a>
            )}
            <p className="mt-3 text-[15px] text-ink-2">{L.turnaround_note}</p>
          </div>
        </div>
        {sample ? (
          <figure>
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img src={sample.src} alt={sample.alt} width={sample.width} height={sample.height} className="aspect-[4/3] w-full rounded-xl bg-paper-3 object-cover" />
            <figcaption><a href={sample.href} className="text-link">{copy.sampleCta}</a></figcaption>
          </figure>
        ) : null}
      </section>

      <section aria-labelledby="create-how" className="mt-16 sm:mt-24">
        <h2 id="create-how" className="font-display text-3xl font-semibold">{L.how_it_works_title}</h2>
        <ol className="mt-6 grid gap-x-10 gap-y-7 md:grid-cols-3">
          {steps.map((text) => (
            <li key={text} className="border-t-2 border-walnut pt-4 text-[17px] leading-relaxed">{text}</li>
          ))}
        </ol>
      </section>

      <section aria-labelledby="create-prepare" className="mt-14 rounded-xl bg-paper-3 p-6 sm:p-8" data-testid="create-prepare">
        <h2 id="create-prepare" className="font-display text-2xl font-semibold">{L.prepare_title}</h2>
        <p className="mt-2 max-w-2xl text-[17px] leading-relaxed text-ink-2">{L.prepare_body}</p>
      </section>

      <section aria-labelledby="create-referral" className="mt-12 border-t border-line pt-8" data-testid="create-referral">
        <h2 id="create-referral" className="text-lg font-semibold">{copy.referral.card_title}</h2>
        <p className="mt-2 max-w-2xl leading-relaxed text-ink-2">{copy.referral.card_body}</p>
        {signedIn ? <a href={accountHref} className="text-link mt-1">{copy.account.page_title}</a> : null}
      </section>
    </div>
  );
}
