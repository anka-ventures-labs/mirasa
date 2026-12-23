/**
 * Owner invitation at the end of a listing. The default target is self-service `/create`
 * (with `?ref=` and `?lang=` carried by `resolveSupplyCtaHref`); an explicit
 * `MIRASA_SUPPLY_CTA_URL` is honoured verbatim and opens in a new tab when external.
 */
export function SupplyCtaBanner({ href, copy }: { href: string; copy: { title: string; body: string; cta: string } }) {
  const external = /^https?:/i.test(href);
  const selfService = href === "/create" || href.startsWith("/create?") || href.startsWith("/create#");
  return (
    <aside aria-labelledby="supply-cta-title" className="flex flex-col gap-5 rounded-xl bg-paper-3 px-5 py-7 sm:flex-row sm:items-center sm:justify-between sm:gap-10 sm:px-8" data-testid="supply-cta">
      <div className="max-w-xl">
        <h2 id="supply-cta-title" className="font-display text-2xl leading-tight font-semibold text-balance">{copy.title}</h2>
        <p className="mt-2 text-[15px] leading-relaxed text-ink-2">{copy.body}</p>
      </div>
      <a href={href} {...(external ? { target: "_blank", rel: "noopener noreferrer" } : {})} data-supply-target={selfService ? "create" : external ? "external" : "path"} className="btn btn-secondary min-h-12 shrink-0">
        {copy.cta}
      </a>
    </aside>
  );
}
