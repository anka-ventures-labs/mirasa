/**
 * `/privacy` and `/terms`: the locked `legal.*` copy, rendered verbatim on the server.
 * Plain document, native anchors, no client code.
 */
import type { CopyDictionary } from "@/lib/listings/copy";
import type { Locale } from "@/lib/listings/schema";
import { localizedPath } from "@/lib/site/locale";
import { SiteShell } from "./SiteShell";

type LegalDocument = Omit<CopyDictionary["legal"]["privacy"], "sections"> & {
  sections: Record<string, { title: string; body: string }>;
};

export function paragraphs(body: string): string[] {
  return body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
}

/** The support mailbox is the only contact in the text; make it tappable. */
function Linked({ text, email }: { text: string; email: string }) {
  const parts = text.split(email);
  return parts.map((part, i) => (
    <span key={i}>
      {part}
      {i < parts.length - 1 ? (
        <a href={`mailto:${email}`} className="focus-ring rounded-sm py-3 font-medium text-accent underline underline-offset-4">{email}</a>
      ) : null}
    </span>
  ));
}

export function LegalPage({ doc, path, locale, copy }: { doc: "privacy" | "terms"; path: string; locale: Locale; copy: CopyDictionary }) {
  const D = copy.legal[doc] as LegalDocument;
  const email = copy.site.footer.support_email;
  const sections = Object.entries(D.sections);
  return (
    <SiteShell locale={locale} copy={copy} localeHref={(l) => localizedPath(path, l)}>
      <article className="lg:grid lg:grid-cols-[15rem_minmax(0,1fr)] lg:gap-x-16" data-testid={`legal-${doc}`}>
        <header className="lg:col-start-2">
          <h1 className="font-display text-4xl leading-[1.12] font-semibold text-balance sm:text-5xl">{D.title}</h1>
          <p className="mt-4 max-w-[60ch] text-lg leading-relaxed text-ink-2">{D.subtitle}</p>
          <p className="mt-3 text-sm text-ink-3">{D.last_updated_label}: {D.last_updated_date}</p>
          <section aria-labelledby="legal-summary" className="mt-8 max-w-[68ch] rounded-xl bg-paper-2 p-5 sm:p-6">
            <h2 id="legal-summary" className="font-semibold">{D.summary_heading}</h2>
            <p className="mt-2 text-[17px] leading-relaxed text-ink-2">{D.summary_body}</p>
          </section>
        </header>

        <nav aria-labelledby="legal-toc" className="mt-10 lg:col-start-1 lg:row-span-2 lg:row-start-1 lg:mt-0">
          <div className="lg:sticky lg:top-8">
            <h2 id="legal-toc" className="text-sm font-semibold text-ink-3">{D.toc_heading}</h2>
            <ol className="mt-1.5">
              {sections.map(([id, s]) => (
                <li key={id}>
                  <a href={`#${id}`} className="focus-ring flex min-h-11 items-center rounded-md py-1.5 text-[15px] leading-snug text-ink-2 hover:text-ink hover:underline hover:underline-offset-4">{s.title}</a>
                </li>
              ))}
            </ol>
          </div>
        </nav>

        <div className="mt-10 max-w-[68ch] space-y-10 lg:col-start-2 lg:mt-12">
          {sections.map(([id, s]) => (
            <section key={id} id={id} aria-labelledby={`${id}-title`} className="scroll-mt-8">
              <h2 id={`${id}-title`} className="font-display text-2xl leading-snug font-semibold">{s.title}</h2>
              {paragraphs(s.body).map((p, i) => (
                <p key={i} className="mt-3 text-[17px] leading-[1.7] text-ink-2"><Linked text={p} email={email} /></p>
              ))}
            </section>
          ))}
        </div>
      </article>
    </SiteShell>
  );
}
