"use client";

/**
 * One listing, for the people who manage it (`/account/listings/<shortId>`). The first line
 * says in a sentence what a visitor gets right now; everything below changes that sentence.
 * Every change is one POST that PostgreSQL authorizes; the page then reloads its data.
 */
import { useRouter } from "next/navigation";
import { useId, useState, useTransition, type FormEvent, type ReactNode } from "react";
import { ShareButton } from "@/components/listing/ShareButton";
import type { FactsPatch, ManagedListing } from "@/lib/account/listings";
import { listingActions, stateBadge, VISIBILITIES, type ListingAction, type Visibility } from "@/lib/account/listing-state";
import type { ManageCopy } from "@/lib/account/manage-copy";
import { formatMoney } from "@/lib/listings/format";
import { interpolate } from "@/lib/listings/interpolate";
import type { Locale } from "@/lib/listings/schema";
import { localizedPath } from "@/lib/site/locale";
import { Badge, formatDate, manageHref } from "./OwnerDashboard";
import { parseAmount } from "./reply-value";

export type ManageQuestion = { id: string | null; topic: string | null; text: string | null; count: number | null };
type Options = Array<{ value: string; label: string }>;

export interface ManageListingProps {
  listing: Omit<ManagedListing, "questions">;
  questions: ManageQuestion[];
  options: { furnishing_level: Options; pet_policy: Options; parking_policy: Options };
  /** Absolute link for visitors, while there is a page behind it. */
  shareUrl: string | null;
  /** What just happened, when it led to a new address. */
  arrived: "link" | "relist" | null;
  locale: Locale;
  copy: ManageCopy;
  common: { cancel: string; copied: string; unknown: string; network: string; rateLimited: string };
}

type Area = "status" | "who" | "terms" | "relist";
type Notice = { area: Area; tone: "ok" | "warn"; text: string };

const H2 = "font-display text-2xl leading-tight font-semibold";
const LABEL = "block text-[15px] font-semibold";

function Message({ notice, area }: { notice: Notice | null; area: Area }) {
  return (
    <div aria-live="polite" data-testid={`notice-${area}`}>
      {notice?.area === area ? (
        <p role={notice.tone === "warn" ? "alert" : undefined} className={`mt-4 border-l-[3px] py-1 pl-3 ${notice.tone === "warn" ? "border-warn text-warn" : "border-ok text-ok"}`}>{notice.text}</p>
      ) : null}
    </div>
  );
}

export function ManageListing({ listing: l, questions, options, shareUrl, arrived, locale, copy, common }: ManageListingProps) {
  const router = useRouter();
  const [sending, setSending] = useState(false);
  const [reloading, startReload] = useTransition();
  const [notice, setNotice] = useState<Notice | null>(null);
  const [asking, setAsking] = useState<ListingAction | null>(null);
  const [relisting, setRelisting] = useState(false);
  const busy = sending || reloading;

  /** Sends one change. `done` is what to say when the page stays where it is. */
  async function run(area: Area, body: Record<string, unknown>, done: (r: { expires_at: string | null }) => string) {
    setSending(true);
    setNotice(null);
    try {
      const res = await fetch(`/api/account/listings/${l.short_id}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify(body),
      });
      const out = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; short_id?: string; expires_at?: string | null };
      if (res.status === 401) {
        window.location.assign(`/signin?next=${encodeURIComponent(manageHref(l.short_id, locale))}${locale === "en" ? "&lang=en" : ""}`);
        return;
      }
      if (!res.ok || !out.ok) {
        const known = out.error && out.error in copy.errors ? copy.errors[out.error as keyof ManageCopy["errors"]] : null;
        setNotice({ area, tone: "warn", text: known ?? (res.status === 429 ? common.rateLimited : common.unknown) });
        if (res.status === 409) startReload(() => router.refresh());
        return;
      }
      setAsking(null);
      if (out.short_id && out.short_id !== l.short_id) {
        const done = body.action === "relist" ? "relist" : "link";
        startReload(() => router.push(localizedPath(`/account/listings/${out.short_id}?done=${done}`, locale)));
        return;
      }
      setNotice({ area, tone: "ok", text: done({ expires_at: out.expires_at ?? null }) });
      startReload(() => router.refresh());
    } catch {
      setNotice({ area, tone: "warn", text: common.network });
    } finally {
      setSending(false);
    }
  }

  // ---- Status -------------------------------------------------------------
  const actions = listingActions(l);
  const open = l.lifecycle === "active" || l.lifecycle === "under_offer";
  const date = l.expires_at ? formatDate(l.expires_at, locale, false) : null;
  const says =
    l.lifecycle === "draft" ? copy.says.draft
    : l.expired ? copy.says.expired
    : ["rented", "sold", "archived"].includes(l.lifecycle) ? copy.says.closed
    : l.lifecycle === "paused" ? (l.owner_paused ? copy.says.owner_paused : copy.says.paused)
    : l.visibility === "private" ? copy.says.private
    : l.share_path === null ? copy.says.unavailable
    : copy.says[l.visibility];
  const term = l.expired || !(open || l.lifecycle === "paused") ? null
    : date === null ? copy.says.no_limit
    : interpolate(open && l.share_path ? copy.says.until : copy.says.until_paused, { date });

  /** What to read before an action that cannot be taken back, or that says more than it seems. */
  const warning = (a: ListingAction): string | null => {
    if (a === "archive") return copy.confirm.archive;
    if (a === "rented" || a === "sold") return [copy.confirm[a], l.is_owner ? copy.confirm[a === "rented" ? "owner_rented" : "owner_sold"] : ""].join(" ").trim();
    if ((a === "publish" || a === "resume" || (a === "renew" && l.lifecycle === "expired")) && l.availability_hold === "rented" && l.transaction_type === "lease" && l.is_owner) return copy.confirm.vacant;
    return null;
  };
  const act = (a: ListingAction) => {
    const confirm = warning(a) !== null;
    const to = { publish: "active", resume: "active", available: "active", under_offer: "under_offer", pause: "paused", rented: "rented", sold: "sold", archive: "archived" } as const;
    if (a === "renew") {
      // Renewing an offer whose home was let in the meantime is a resumption.
      const body = l.lifecycle === "expired" ? { action: "transition", to: "active", revision: l.revision, confirm } : { action: "renew", revision: l.revision };
      return run("status", body, (r) => interpolate(copy.done.renew, { date: r.expires_at ? formatDate(r.expires_at, locale, false) : "" }));
    }
    if (a === "release_hold") return run("status", { action: "release_hold", revision: l.revision }, () => copy.done.release_hold);
    return run("status", { action: "transition", to: to[a], revision: l.revision, confirm }, () => copy.done.transition);
  };

  const canRelist = l.can_relist && l.availability_hold !== "sold" && (l.expired || ["rented", "sold", "archived"].includes(l.lifecycle));
  const badge = stateBadge({ ...l, reachable: l.share_path !== null }, copy);
  const canChooseWho = (l.is_lister || l.is_owner) && !["rented", "sold", "archived"].includes(l.lifecycle);

  return (
    <div className="break-words">
      <a href={localizedPath("/account", locale)} className="text-link">{copy.back}</a>

      <header className="mt-3 border-b border-line pb-8">
        <Badge badge={badge} testId="manage-state" />
        <h1 className="mt-3 max-w-[24ch] font-display text-[2rem] leading-[1.15] font-semibold text-balance sm:text-[2.75rem]">{l.title}</h1>
        <p className="mt-4 max-w-[58ch] text-lg leading-relaxed" data-testid="manage-says">
          {says} {term ? <span className="text-ink-2">{term}</span> : null}
        </p>
        {arrived ? (
          <p role="status" className="mt-5 max-w-[58ch] border-l-[3px] border-ok py-1 pl-3 text-ok" data-testid="manage-arrived">{copy.done[arrived]}</p>
        ) : null}
        {shareUrl ? (
          <div className="mt-5 max-w-2xl" data-testid="manage-share">
            <label htmlFor="share-link" className="text-[15px] text-ink-2">{copy.link_label}</label>
            <input id="share-link" readOnly value={shareUrl} onFocus={(e) => e.currentTarget.select()} className="field mt-1.5 bg-paper-2" />
          </div>
        ) : null}
        <div className="mt-4 flex flex-wrap gap-2.5">
          {shareUrl ? <ShareButton url={shareUrl} title={l.title} label={copy.copy_link_cta} copiedLabel={common.copied} className="btn btn-primary" /> : null}
          {l.share_path ? <a href={localizedPath(l.share_path, locale)} className="btn btn-secondary" data-testid="manage-view">{copy.view_cta}</a> : null}
          <a href={localizedPath(`/account/listings/${l.short_id}/preview`, locale)} className="btn btn-secondary" data-testid="manage-preview">{copy.preview_cta}</a>
          {l.lead_count ? <p className="self-center px-1 text-[15px] text-ink-2">{interpolate(copy.leads, { count: l.lead_count })}</p> : null}
        </div>
      </header>

      {questions.length ? (
        <section id="questions" aria-labelledby="questions-title" className="mt-8 scroll-mt-6 rounded-xl bg-lamp/45 p-5 sm:p-6" data-testid="manage-questions">
          <h2 id="questions-title" className={H2}>{questions[0]!.id ? copy.questions_title : copy.questions_owner_title}</h2>
          <ul className="mt-2 divide-y divide-walnut/15">
            {questions.map((q) => (
              <li key={q.id ?? q.topic} className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 py-3">
                <div className="min-w-0 flex-1 basis-64">
                  <p className="font-semibold whitespace-pre-line">{q.text ?? q.topic}</p>
                  {q.text ? (
                    <p className="mt-0.5 text-[15px] text-ink-2">
                      {[q.topic ? interpolate(copy.question_about, { field: q.topic }) : null, q.count ? interpolate(copy.question_count, { count: q.count }) : null].filter(Boolean).join(". ")}
                    </p>
                  ) : null}
                </div>
                {q.id ? <a href={localizedPath(`/account/questions/${q.id}`, locale)} className="text-link">{copy.question_answer}<span className="sr-only">: {q.text}</span></a> : null}
              </li>
            ))}
          </ul>
        </section>
      ) : null}

      {/* Someone who cannot edit the terms gets the two remaining sections side by side. */}
      <div className={`mt-10 grid gap-x-14 gap-y-12 ${l.facts ? "lg:grid-cols-[minmax(0,1fr)_21.5rem]" : ""}`}>
        <div className={`min-w-0 ${l.facts ? "space-y-12 lg:col-start-2 lg:row-start-1" : "grid gap-x-14 gap-y-12 lg:grid-cols-2"}`}>
          <section aria-labelledby="status-title" data-testid="manage-status">
            <h2 id="status-title" className={H2}>{copy.status_title}</h2>
            {l.lifecycle === "draft" && l.is_lister ? <p className="mt-2 text-[15px] leading-relaxed text-ink-2">{copy.publish_note}</p> : null}
            {l.lifecycle === "paused" && l.expired && l.is_lister ? <p className="mt-2 text-[15px] leading-relaxed text-ink-2">{copy.renew_first}</p> : null}
            {actions.length ? (
              <div className="mt-4 grid grid-cols-2 gap-2.5">
                {actions.map((a, i) => (
                  <button
                    key={a}
                    type="button"
                    disabled={busy}
                    aria-expanded={warning(a) ? asking === a : undefined}
                    onClick={() => {
                      if (!warning(a)) return void act(a);
                      setNotice(null);
                      setAsking(asking === a ? null : a);
                    }}
                    className={`btn ${i === 0 && ["publish", "renew", "resume"].includes(a) ? "btn-primary col-span-2" : "btn-secondary"}`}
                    data-action={a}
                  >
                    {copy.actions[a]}
                  </button>
                ))}
              </div>
            ) : !canRelist ? <p className="mt-2 text-ink-2">{copy.no_actions}</p> : null}
            {asking && actions.includes(asking) ? (
              <div className="mt-3 rounded-xl border border-line-strong p-4" data-testid="manage-confirm">
                <p className="text-[15px] leading-relaxed">{warning(asking)}</p>
                <div className="mt-3 flex flex-wrap gap-2.5">
                  <button type="button" disabled={busy} onClick={() => void act(asking)} className="btn btn-primary">{copy.actions[asking]}</button>
                  <button type="button" disabled={busy} onClick={() => setAsking(null)} className="btn btn-secondary">{common.cancel}</button>
                </div>
              </div>
            ) : null}
            <Message notice={notice} area="status" />

            {canRelist ? (
              <div className="mt-4">
                <button type="button" aria-expanded={relisting} onClick={() => setRelisting(!relisting)} className="btn btn-primary w-full" data-action="relist">{copy.actions.relist}</button>
                {relisting ? <RelistForm l={l} busy={busy} locale={locale} copy={copy} onInvalid={(text) => setNotice({ area: "relist", tone: "warn", text })} onSend={(body) => run("relist", body, () => copy.done.relist)} /> : null}
                <Message notice={notice} area="relist" />
              </div>
            ) : null}
          </section>

          {canChooseWho ? (
            <section aria-labelledby="who-title" data-testid="manage-visibility">
              <h2 id="who-title" className={H2}>{copy.who_title}</h2>
              <WhoForm key={l.visibility} l={l} busy={busy} copy={copy} onSend={(visibility) => run("who", { action: "visibility", visibility, revision: l.revision }, () => copy.done.visibility)} />
              <Message notice={notice} area="who" />
            </section>
          ) : null}
        </div>

        {l.facts ? (
          <section aria-labelledby="terms-title" className="min-w-0 lg:col-start-1 lg:row-start-1" data-testid="manage-terms">
            <h2 id="terms-title" className={H2}>{copy.terms_title}</h2>
            <p className="mt-2 max-w-[58ch] text-[15px] leading-relaxed text-ink-2">{copy.terms_note}</p>
            <TermsForm
              // A saved change starts the form again from what is stored.
              key={JSON.stringify([l.facts, l.list_price])}
              l={l} options={options} busy={busy} locale={locale} copy={copy}
              locked={["rented", "sold", "archived"].includes(l.lifecycle)}
              onInvalid={(text) => setNotice({ area: "terms", tone: "warn", text })}
              onSend={(patch) => run("terms", { action: "facts", patch, revision: l.revision }, () => (l.lifecycle === "draft" ? copy.done.facts_draft : copy.done.facts))}
            />
            <Message notice={notice} area="terms" />
          </section>
        ) : null}
      </div>
    </div>
  );
}

function RadioCard({ name, checked, disabled, onChange, title, children }: { name: string; checked: boolean; disabled?: boolean; onChange: () => void; title: string; children?: ReactNode }) {
  return (
    <label className="flex cursor-pointer items-start gap-3 rounded-[10px] border border-line-strong p-3.5 has-[:checked]:border-accent has-[:checked]:bg-paper-2 has-[:disabled]:cursor-not-allowed has-[:disabled]:opacity-60 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-offset-2 has-[:focus-visible]:outline-accent">
      <input type="radio" name={name} checked={checked} disabled={disabled} onChange={onChange} className="mt-0.5 size-5 shrink-0 accent-[var(--color-accent)]" />
      <span className="min-w-0">
        <span className="block font-semibold">{title}</span>
        {children ? <span className="mt-1 block text-[15px] leading-relaxed text-ink-2">{children}</span> : null}
      </span>
    </label>
  );
}

function WhoForm({ l, busy, copy, onSend }: { l: ManageListingProps["listing"]; busy: boolean; copy: ManageCopy; onSend: (v: Visibility) => void }) {
  const name = useId();
  const [who, setWho] = useState<Visibility>(l.visibility);
  const cap = l.is_owner || !l.visibility_ceiling ? 0 : VISIBILITIES.indexOf(l.visibility_ceiling);
  return (
    <form onSubmit={(e: FormEvent) => { e.preventDefault(); onSend(who); }}>
      <fieldset className="mt-4 space-y-2.5">
        <legend className="sr-only">{copy.who_title}</legend>
        {VISIBILITIES.map((v, i) => (
          <RadioCard key={v} name={name} checked={who === v} disabled={i < cap && l.visibility !== v} onChange={() => setWho(v)} title={copy.visibility[v]}>{copy.who[v]}</RadioCard>
        ))}
      </fieldset>
      {cap ? <p className="mt-3 text-[15px] text-ink-2">{copy.who_limited}</p> : null}
      {who === "unlisted" && l.visibility !== "unlisted" && l.link_will_change ? <p className="mt-3 border-l-[3px] border-warn py-1 pl-3 text-[15px] text-warn" data-testid="who-new-link">{copy.who_new_link}</p> : null}
      <button type="submit" disabled={busy || who === l.visibility} className="btn btn-primary mt-4 w-full">{copy.who_save}</button>
    </form>
  );
}

function RelistForm({ l, busy, locale, copy, onSend, onInvalid }: { l: ManageListingProps["listing"]; busy: boolean; locale: Locale; copy: ManageCopy; onSend: (body: Record<string, unknown>) => void; onInvalid: (text: string) => void }) {
  const id = useId();
  const [kind, setKind] = useState(l.transaction_type);
  const [title, setTitle] = useState(l.title);
  const [price, setPrice] = useState(l.list_price === null ? "" : String(l.list_price));
  const [vacant, setVacant] = useState(false);
  const let_ = l.availability_hold === "rented" && kind === "lease";
  const amount = parseAmount(price, false);
  return (
    <form
      className="mt-4 space-y-4 rounded-xl bg-paper-3 p-5"
      data-testid="relist-form"
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        if (!amount) return onInvalid(copy.errors.invalid_money_vnd);
        onSend({ action: "relist", transaction_type: kind, title: title.trim(), list_price: amount, confirm_available: let_ && vacant });
      }}
    >
      <p className="text-[15px] leading-relaxed text-ink-2">{copy.relist_note}</p>
      <fieldset>
        <legend className={LABEL}>{copy.relist_kind}</legend>
        <div className="mt-1.5 grid grid-cols-2 gap-2">
          <RadioCard name={`${id}-kind`} checked={kind === "lease"} onChange={() => { setKind("lease"); setPrice(""); }} title={copy.relist_lease} />
          <RadioCard name={`${id}-kind`} checked={kind === "sale"} onChange={() => { setKind("sale"); setPrice(""); }} title={copy.relist_sale} />
        </div>
      </fieldset>
      <div>
        <label htmlFor={`${id}-title`} className={LABEL}>{copy.relist_title}</label>
        <input id={`${id}-title`} value={title} onChange={(e) => setTitle(e.target.value)} required maxLength={200} className="field mt-1.5" />
      </div>
      <div>
        <label htmlFor={`${id}-price`} className={LABEL}>{kind === "lease" ? copy.terms.rent : copy.terms.price}</label>
        <input id={`${id}-price`} value={price} onChange={(e) => setPrice(e.target.value)} required inputMode="numeric" className="field mt-1.5" />
        {amount ? <p className="mt-1 text-[15px] text-ink-2">{formatMoney(amount, "VND", locale)}</p> : null}
      </div>
      {let_ ? (
        <label className="flex min-h-11 items-center gap-3 font-semibold">
          <input type="checkbox" required checked={vacant} onChange={(e) => setVacant(e.target.checked)} className="size-5 accent-[var(--color-accent)]" />
          {copy.relist_vacant}
        </label>
      ) : null}
      <button type="submit" disabled={busy} className="btn btn-primary w-full">{copy.relist_submit}</button>
    </form>
  );
}

type TermValues = Record<"price" | "deposit" | "advance" | "available" | "furnishing" | "pets" | "parking" | "fees" | "noteVi" | "noteEn", string>;

/** What is on record, as the form shows it. "Not included" is an answer, so it gets one. */
export function termValues(l: Pick<ManageListingProps["listing"], "facts" | "list_price">): TermValues {
  const f = l.facts ?? {};
  const plain = (key: keyof NonNullable<typeof l.facts>, excluded = "") => {
    const fact = f[key];
    if (fact?.state === "excluded") return excluded;
    return fact?.state === "confirmed" && (typeof fact.value === "string" || typeof fact.value === "number") ? String(fact.value) : "";
  };
  const note = f.fee_responsibility_note?.state === "confirmed" ? (f.fee_responsibility_note.value as { vi?: string; en?: string } | null) : null;
  return {
    price: l.list_price === null ? "" : String(l.list_price),
    deposit: plain("deposit_months", "0"),
    advance: plain("advance_payment_months", "0"),
    available: plain("availability_date"),
    furnishing: plain("furnishing_level", "bare"),
    pets: plain("pet_policy", "not_allowed"),
    parking: plain("parking_policy", "not_available"),
    fees: f.taxes_and_fees_included?.state === "confirmed" ? "in" : f.taxes_and_fees_included?.state === "excluded" ? "out" : "",
    noteVi: note?.vi ?? "",
    noteEn: note?.en && note.en !== note.vi ? note.en : "",
  };
}

/** Only what was changed. A field name when something typed cannot be used. */
export function termsPatch(before: TermValues, now: TermValues): FactsPatch | { invalid: "invalid_money_vnd" | "invalid_months" } {
  const patch: FactsPatch = {};
  const changed = (...keys: Array<keyof TermValues>) => keys.some((k) => before[k].trim() !== now[k].trim());
  if (changed("price")) {
    const price = parseAmount(now.price, false);
    if (!price) return { invalid: "invalid_money_vnd" };
    patch.list_price = price;
  }
  for (const [key, field] of [["deposit", "deposit_months"], ["advance", "advance_payment_months"]] as const) {
    if (!changed(key)) continue;
    const n = now[key].trim() === "" ? null : /^\d{1,3}$/.test(now[key].trim()) ? Number(now[key]) : NaN;
    if (n !== null && !(n <= 120)) return { invalid: "invalid_months" };
    patch[field] = n;
  }
  if (changed("available")) patch.availability_date = now.available || null;
  if (changed("furnishing")) patch.furnishing_level = now.furnishing || null;
  if (changed("pets")) patch.pet_policy = now.pets || null;
  if (changed("parking")) patch.parking_policy = now.parking || null;
  if (changed("fees")) patch.taxes_and_fees_included = now.fees === "" ? null : now.fees === "in";
  if (changed("noteVi", "noteEn")) {
    const [vi, en] = [now.noteVi.trim(), now.noteEn.trim()];
    patch.fee_responsibility_note = vi || en ? { vi: vi || en, en: en || vi } : null;
  }
  return patch;
}

function TermsForm({ l, options, busy, locked, locale, copy, onSend, onInvalid }: {
  l: ManageListingProps["listing"];
  options: ManageListingProps["options"];
  busy: boolean;
  locked: boolean;
  locale: Locale;
  copy: ManageCopy;
  onSend: (patch: FactsPatch) => void;
  onInvalid: (text: string) => void;
}) {
  const id = useId();
  const [before] = useState(() => termValues(l));
  const [now, setNow] = useState(before);
  const T = copy.terms;
  const lease = l.transaction_type === "lease";
  const amount = parseAmount(now.price, false);
  const set = (key: keyof TermValues) => (e: { target: { value: string } }) => setNow((v) => ({ ...v, [key]: e.target.value }));
  const field = (key: keyof TermValues, label: string, control: (props: { id: string; value: string; onChange: (e: { target: { value: string } }) => void; className: string }) => ReactNode, hint?: string) => (
    <div>
      <label htmlFor={`${id}-${key}`} className={LABEL}>{label}</label>
      {control({ id: `${id}-${key}`, value: now[key], onChange: set(key), className: "field mt-1.5" })}
      {hint ? <p className="mt-1 text-sm text-ink-3">{hint}</p> : null}
    </div>
  );
  const choice = (key: keyof TermValues, label: string, list: Options) => field(key, label, (p) => (
    <select {...p}>
      <option value="">{T.unknown}</option>
      {list.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
    </select>
  ));
  return (
    <form
      noValidate
      onSubmit={(e: FormEvent) => {
        e.preventDefault();
        const patch = termsPatch(before, now);
        if ("invalid" in patch) onInvalid(copy.errors[patch.invalid]);
        else if (Object.keys(patch).length === 0) onInvalid(copy.terms_same);
        else onSend(patch);
      }}
      data-testid="terms-form"
    >
      <fieldset disabled={busy || locked} className="mt-5 grid gap-x-5 gap-y-5 disabled:opacity-70 sm:grid-cols-2">
        <legend className="sr-only">{copy.terms_title}</legend>
        <div className="sm:col-span-2">
          {field("price", lease ? T.rent : T.price, (p) => <input {...p} inputMode="numeric" className="field mt-1.5 font-display text-2xl font-semibold" />)}
          <p className="mt-1 min-h-6 text-[15px] text-ink-2" aria-live="polite">{amount ? formatMoney(amount, "VND", locale) : null}</p>
        </div>
        {lease ? field("deposit", T.deposit, (p) => <input {...p} inputMode="numeric" maxLength={3} />, T.months_hint) : null}
        {lease ? field("advance", T.advance, (p) => <input {...p} inputMode="numeric" maxLength={3} />, T.months_hint) : null}
        {field("available", T.available, (p) => <input {...p} type="date" />)}
        {choice("furnishing", T.furnishing, options.furnishing_level)}
        {choice("pets", T.pets, options.pet_policy)}
        {choice("parking", T.parking, options.parking_policy)}
        <div className="sm:col-span-2">{choice("fees", T.fees, [{ value: "in", label: T.fees_in }, { value: "out", label: T.fees_out }])}</div>
        <div className="sm:col-span-2">{field("noteVi", T.note_vi, (p) => <textarea {...p} rows={2} maxLength={1000} />)}</div>
        <div className="sm:col-span-2">{field("noteEn", T.note_en, (p) => <textarea {...p} rows={2} maxLength={1000} />, T.note_hint)}</div>
        {locked ? <p className="text-ink-2 sm:col-span-2">{copy.errors.listing_closed}</p> : <button type="submit" className="btn btn-primary min-h-12 sm:col-span-2 sm:justify-self-start sm:px-6">{copy.terms_save}</button>}
      </fieldset>
    </form>
  );
}
