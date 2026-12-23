"use client";

/**
 * Step 2 — photos, one slow continuous walkthrough and an optional plan (§5.4,
 * `AGENTS.md:6,12`). Resumable multipart uploads straight to private storage through
 * C1's presigned parts. Missing items never block: only one photo is required.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { DEFAULT_UPLOAD_LIMITS, type MediaKind } from "@/lib/uploads/constants";
import { interpolate } from "@/lib/listings/interpolate";
import type { IntakeAsset } from "./intake-client";
import type { IntakeUiCopy } from "./copy-slices";
import {
  acceptAttribute,
  formatBytes,
  localSessionStore,
  MultipartUpload,
  precheckFile,
  type UploadErrorCode,
  type UploadSnapshot,
} from "./upload-client";
import { CheckIcon, IntakeCard, Spinner } from "./ui";

type Item = {
  id: string;
  kind: MediaKind;
  name: string;
  size: number;
  snapshot: UploadSnapshot;
  upload: MultipartUpload | null;
  /** A refusal before any bytes moved (type or size). */
  precheck: UploadErrorCode | null;
};

const KINDS: readonly MediaKind[] = ["photo", "video", "document"];

let seq = 0;

export function MediaUploadCard({
  draftId,
  assets,
  totalBytes,
  copy,
  locale,
  onUploaded,
  highlighted,
  guideFocus,
  disabled,
}: {
  draftId: string;
  assets: readonly IntakeAsset[];
  totalBytes: number;
  copy: IntakeUiCopy;
  locale: string;
  onUploaded: () => void;
  highlighted: boolean;
  /** A capture guide Mira asked to show (`explain_capture`). */
  guideFocus: MediaKind | null;
  disabled: boolean;
}) {
  const M = copy.intake.media_card;
  const [items, setItems] = useState<Item[]>([]);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const inputs = useRef<Record<MediaKind, HTMLInputElement | null>>({ photo: null, video: null, document: null });
  const onUploadedRef = useRef(onUploaded);
  onUploadedRef.current = onUploaded;

  const guide: Record<MediaKind, { title: string; body: string }> = {
    photo: { title: M.photos_guide_title, body: M.photos_guide_body },
    video: { title: M.walkthrough_guide_title, body: M.walkthrough_guide_body },
    document: { title: M.plan_guide_title, body: M.plan_guide_body },
  };

  const patchItem = useCallback((id: string, patch: Partial<Item>) => {
    setItems((list) => list.map((it) => (it.id === id ? { ...it, ...patch } : it)));
  }, []);

  const addFiles = (kind: MediaKind, files: FileList | File[] | null) => {
    if (!files || disabled) return;
    const storage = (() => {
      try {
        return window.localStorage;
      } catch {
        return null;
      }
    })();
    const next: Item[] = [];
    for (const file of Array.from(files).slice(0, 40)) {
      const id = `u${++seq}`;
      const precheck = precheckFile(file, kind);
      const base: UploadSnapshot = { phase: precheck ? "failed" : "queued", loadedBytes: 0, totalBytes: file.size, percent: 0, error: precheck, assetId: null };
      if (precheck) {
        next.push({ id, kind, name: file.name, size: file.size, snapshot: base, upload: null, precheck });
        continue;
      }
      const upload = new MultipartUpload({
        draftId,
        file,
        kind,
        sessions: localSessionStore(storage),
        onChange: (snapshot) => {
          patchItem(id, { snapshot });
          if (snapshot.phase === "done") onUploadedRef.current();
        },
      });
      next.push({ id, kind, name: file.name, size: file.size, snapshot: base, upload, precheck: null });
    }
    setItems((list) => [...next, ...list]);
  };

  // Start queued uploads two at a time; parts inside each run in parallel.
  useEffect(() => {
    const active = items.filter((i) => i.upload && (i.snapshot.phase === "uploading" || i.snapshot.phase === "completing")).length;
    const queued = items.filter((i) => i.upload && i.snapshot.phase === "queued");
    for (const item of queued.slice(0, Math.max(0, 2 - active))) void item.upload!.start();
  }, [items]);

  // Resume automatically when the connection comes back.
  useEffect(() => {
    const online = () => {
      for (const i of itemsRef.current) if (i.upload && i.snapshot.phase === "failed" && i.snapshot.error === "network") void i.upload.start();
    };
    window.addEventListener("online", online);
    return () => window.removeEventListener("online", online);
  }, []);

  const errorText = (item: Item): string => {
    switch (item.snapshot.error) {
      case "unsupported_type":
      case "too_large":
      case "kind_limit":
        return guide[item.kind].body;
      case "draft_full":
        return M.limits_note;
      case "rate_limited":
        return copy.common.rate_limited;
      case "network":
        return M.upload_failed_retry;
      default:
        return copy.common.unknown_error;
    }
  };

  const nf = new Intl.NumberFormat(locale);
  const visibleAssets = assets.filter((a) => a.status !== "deleted" && a.status !== "uploading");
  const doneAssetIds = new Set(items.map((i) => i.snapshot.assetId).filter(Boolean));
  const usedPct = Math.min(100, Math.round((totalBytes / DEFAULT_UPLOAD_LIMITS.maxDraftBytes) * 100));

  return (
    <IntakeCard id="media" title={copy.intake.checklist.step_media} subtitle={M.subtitle} highlighted={highlighted}>
      <div className="grid gap-3">
        {KINDS.map((kind) => {
          const count = visibleAssets.filter((a) => a.kind === kind && (a.status === "uploaded" || a.status === "verified")).length;
          const max = DEFAULT_UPLOAD_LIMITS.perKind[kind].maxCount;
          const focused = guideFocus === kind;
          return (
            <div
              key={kind}
              data-testid={`media-tile-${kind}`}
              onDragOver={(e) => {
                if (!disabled) e.preventDefault();
              }}
              onDrop={(e) => {
                e.preventDefault();
                addFiles(kind, e.dataTransfer.files);
              }}
              className={`flex min-w-0 flex-col rounded-xl border p-4 ${focused ? "border-accent bg-accent/5" : "border-line bg-paper/50"}`}
            >
              <div className="flex items-center justify-between gap-2">
                <KindBadge kind={kind} label={guide[kind].title} />
                <span className="text-xs font-semibold text-ink-3 tabular-nums" aria-hidden>
                  {nf.format(count)}/{nf.format(max)}
                </span>
              </div>
              <p className="mt-2.5 flex-1 text-sm leading-relaxed text-ink-2">{guide[kind].body}</p>
              <input
                ref={(el) => {
                  inputs.current[kind] = el;
                }}
                type="file"
                multiple
                accept={acceptAttribute(kind)}
                className="sr-only"
                tabIndex={-1}
                aria-hidden
                data-testid={`media-input-${kind}`}
                onChange={(e) => {
                  addFiles(kind, e.target.files);
                  e.target.value = "";
                }}
              />
              <button
                type="button"
                disabled={disabled}
                onClick={() => inputs.current[kind]?.click()}
                aria-label={`${M.upload_cta}: ${guide[kind].title}`}
                className="btn btn-secondary mt-3 self-start"
                data-testid={`media-pick-${kind}`}
              >
                <svg aria-hidden viewBox="0 0 24 24" className="size-4" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                  <path d="M12 16V4m0 0-4.5 4.5M12 4l4.5 4.5M4 16v2.5A1.5 1.5 0 0 0 5.5 20h13a1.5 1.5 0 0 0 1.5-1.5V16" />
                </svg>
                {M.upload_cta}
              </button>
            </div>
          );
        })}
      </div>

      {items.some((i) => i.snapshot.phase !== "cancelled") || visibleAssets.length > 0 ? (
        <ul className="mt-5 divide-y divide-line overflow-hidden rounded-xl border border-line bg-paper" data-testid="media-list">
          {items.filter((item) => item.snapshot.phase !== "cancelled").map((item) => {
            const s = item.snapshot;
            const busy = s.phase === "uploading" || s.phase === "completing" || s.phase === "queued";
            return (
              <li key={item.id} className="flex flex-col gap-2 p-3.5 sm:p-4" data-testid="media-item" data-phase={s.phase}>
                <div className="flex min-w-0 items-center gap-3">
                  <KindIcon kind={item.kind} />
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-semibold text-ink">{item.name}</p>
                    <p className="text-xs text-ink-3 tabular-nums">{formatBytes(item.size, locale)}</p>
                  </div>
                  {s.phase === "done" ? (
                    <span className="inline-flex items-center gap-1 rounded-full bg-ok/10 px-2.5 py-1 text-xs font-semibold text-ok">
                      <CheckIcon className="size-3.5" />
                      {copy.intake.status.saved}
                    </span>
                  ) : busy ? (
                    <button
                      type="button"
                      onClick={() => void item.upload?.cancel()}
                      className="btn btn-secondary shrink-0"
                      data-testid="media-cancel"
                    >
                      {copy.common.cancel}
                    </button>
                  ) : null}
                </div>
                {busy ? (
                  <div className="flex items-center gap-3">
                    <div
                      className="h-1.5 flex-1 overflow-hidden rounded-full bg-paper-2"
                      role="progressbar"
                      aria-label={item.name}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={s.percent}
                    >
                      <div className="h-full rounded-full bg-accent transition-[width] duration-300" style={{ width: `${s.percent}%` }} />
                    </div>
                    <span className="inline-flex shrink-0 items-center gap-1.5 text-xs font-semibold text-ink-2 tabular-nums" aria-live="polite">
                      {s.phase === "completing" ? <Spinner className="size-3.5" /> : null}
                      {interpolate(M.uploading_label, { percent: s.percent })}
                    </span>
                  </div>
                ) : s.phase === "failed" ? (
                  s.error === "network" && item.upload ? (
                    <button
                      type="button"
                      onClick={() => void item.upload?.start()}
                      className="btn btn-secondary self-start"
                      data-testid="media-resume"
                    >
                      {M.upload_failed_retry} {interpolate(M.uploading_label, { percent: s.percent })}
                    </button>
                  ) : (
                    <p className="text-xs leading-relaxed text-warn" role="alert">
                      {errorText(item)}
                    </p>
                  )
                ) : null}
              </li>
            );
          })}
          {visibleAssets
            .filter((a) => !doneAssetIds.has(a.id))
            .map((asset) => (
              <li key={asset.id} className="flex min-w-0 items-center gap-3 p-3.5 sm:p-4" data-testid="media-asset">
                <KindIcon kind={asset.kind} />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-semibold text-ink">{asset.originalFilename ?? guide[asset.kind].title}</p>
                  <p className="text-xs text-ink-3 tabular-nums">{formatBytes(asset.sizeBytes, locale)}</p>
                </div>
                {asset.status === "rejected" ? (
                  <span className="rounded-full bg-warn/10 px-2.5 py-1 text-xs font-semibold text-warn">{copy.facts.excluded_badge}</span>
                ) : (
                  <span className="inline-flex items-center gap-1 rounded-full bg-ok/10 px-2.5 py-1 text-xs font-semibold text-ok">
                    <CheckIcon className="size-3.5" />
                    {copy.intake.status.saved}
                  </span>
                )}
              </li>
            ))}
        </ul>
      ) : null}

      <div className="mt-5 grid gap-3 text-xs leading-relaxed text-ink-3 sm:grid-cols-2">
        <div>
          <div className="mb-1.5 h-1 overflow-hidden rounded-full bg-paper-2" aria-hidden>
            <div className="h-full rounded-full bg-ink-3" style={{ width: `${Math.max(usedPct, totalBytes > 0 ? 2 : 0)}%` }} />
          </div>
          <p>
            <span className="font-semibold text-ink-2 tabular-nums">
              {formatBytes(totalBytes, locale)} / {formatBytes(DEFAULT_UPLOAD_LIMITS.maxDraftBytes, locale)}
            </span>{" "}
            {M.limits_note}
          </p>
        </div>
        <p>{M.missing_optional_note}</p>
      </div>
    </IntakeCard>
  );
}

function KindBadge({ kind, label }: { kind: MediaKind; label: string }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-2 text-sm font-semibold text-ink">
      <KindIcon kind={kind} small />
      <span className="min-w-0">{label}</span>
    </span>
  );
}

function KindIcon({ kind, small }: { kind: MediaKind; small?: boolean }) {
  const tone = kind === "photo" ? "bg-accent/10 text-accent" : kind === "video" ? "bg-ink/10 text-ink" : "bg-warn/10 text-warn";
  return (
    <span aria-hidden className={`grid shrink-0 place-items-center rounded-xl ${tone} ${small ? "size-7" : "size-9"}`}>
      <svg viewBox="0 0 24 24" className={small ? "size-4" : "size-[18px]"} fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round">
        {kind === "photo" ? (
          <>
            <rect x="3.5" y="5" width="17" height="14" rx="2.5" />
            <circle cx="9" cy="10" r="1.6" />
            <path d="m20 16-4.5-4.5L7 19" />
          </>
        ) : kind === "video" ? (
          <>
            <rect x="3" y="6" width="13" height="12" rx="2.5" />
            <path d="m16 10.5 5-3v9l-5-3z" />
          </>
        ) : (
          <>
            <path d="M4 4h16v16H4z" />
            <path d="M4 12h9v8M13 4v5h7" />
          </>
        )}
      </svg>
    </span>
  );
}
