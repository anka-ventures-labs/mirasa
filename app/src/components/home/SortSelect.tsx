"use client";

/** Sorting applies on change; without scripts the button beside it does. */
import { useEffect, useState } from "react";

export function SortSelect({ value, options, label, apply }: { value: string; options: Array<{ value: string; label: string }>; label: string; apply: string }) {
  const [live, setLive] = useState(false);
  useEffect(() => setLive(true), []);
  return (
    <>
      <label className="flex items-center gap-2 text-[15px] whitespace-nowrap text-ink-2">
        {label}
        <select name="sort" defaultValue={value} onChange={(e) => e.currentTarget.form?.requestSubmit()} className="field !min-h-11 !w-auto cursor-pointer !py-1.5">
          {options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
        </select>
      </label>
      {live ? null : <button type="submit" className="btn btn-secondary">{apply}</button>}
    </>
  );
}
