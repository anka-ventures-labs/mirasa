/**
 * Resumable multipart uploader for the intake media card (§2.5, §8.4 C1/C5).
 *
 * Talks to C1's Uppy-compatible endpoints:
 *   POST /api/uploads/multipart/create     { draftId, kind, filename, contentType, sizeBytes }
 *   POST /api/uploads/multipart/sign-part  { draftId, assetId, uploadId, key, partNumber, contentLength }
 *   PUT  <presigned url>                   exact part bytes → ETag
 *   POST /api/uploads/multipart/complete   { draftId, assetId, uploadId, key, parts: [{ partNumber, etag }] }
 *   POST /api/uploads/multipart/abort      { draftId, assetId, uploadId, key }
 *
 * Parts are planned exactly like the server (`computeMultipartPlan`): every part is
 * `partSizeBytes` except the last. Finished parts are kept, so a dropped connection
 * resumes from the next missing part (in memory, and across a reload when the same
 * file is chosen again: the session is remembered in localStorage by a fingerprint
 * of name, size and modification time; no bytes are stored).
 */
import {
  ALLOWED_EXTENSIONS_BY_KIND,
  DEFAULT_UPLOAD_LIMITS,
  defaultMimeForExtension,
  extractAllowedExtension,
  inferMediaKindFromExtension,
  type MediaKind,
} from "@/lib/uploads/constants";

export type UploadPhase = "queued" | "uploading" | "completing" | "done" | "paused" | "failed" | "cancelled";

export type UploadErrorCode =
  | "unsupported_type"
  | "too_large"
  | "draft_full"
  | "kind_limit"
  | "rate_limited"
  | "network"
  | "rejected"
  | "unknown";

export type UploadSnapshot = {
  phase: UploadPhase;
  loadedBytes: number;
  totalBytes: number;
  percent: number;
  error: UploadErrorCode | null;
  assetId: string | null;
};

export type UploadSession = {
  draftId: string;
  assetId: string;
  uploadId: string;
  key: string;
  partSizeBytes: number;
  totalParts: number;
  /** partNumber → ETag */
  parts: Record<number, string>;
};

export type PostJson = (url: string, body: unknown, signal?: AbortSignal) => Promise<{ status: number; body: Record<string, unknown> | null }>;
export type PutPart = (
  url: string,
  headers: Record<string, string>,
  blob: Blob,
  onProgress: (loadedBytes: number) => void,
  signal: AbortSignal,
) => Promise<{ status: number; etag: string | null }>;

export type UploadTransport = { postJson: PostJson; putPart: PutPart };

export type SessionStore = {
  load(fingerprint: string): UploadSession | null;
  save(fingerprint: string, session: UploadSession): void;
  clear(fingerprint: string): void;
};

// ---------------------------------------------------------------------------
// Client-side pre-checks (the server re-checks everything)
// ---------------------------------------------------------------------------

export function acceptAttribute(kind: MediaKind): string {
  return ALLOWED_EXTENSIONS_BY_KIND[kind].map((ext) => `.${ext}`).join(",");
}

export function precheckFile(file: { name: string; size: number }, kind: MediaKind): UploadErrorCode | null {
  const ext = extractAllowedExtension(file.name);
  if (!ext || inferMediaKindFromExtension(ext) !== kind) return "unsupported_type";
  if (!Number.isInteger(file.size) || file.size <= 0) return "unsupported_type";
  if (file.size > DEFAULT_UPLOAD_LIMITS.perKind[kind].maxFileBytes) return "too_large";
  return null;
}

export function contentTypeFor(file: { name: string; type?: string }): string {
  const ext = extractAllowedExtension(file.name);
  const declared = (file.type ?? "").trim();
  if (declared.length >= 3 && declared.length <= 120) return declared;
  return ext ? defaultMimeForExtension(ext) : "application/octet-stream";
}

export function fileFingerprint(draftId: string, file: { name: string; size: number; lastModified?: number }): string {
  return `${draftId}:${file.name}:${file.size}:${file.lastModified ?? 0}`;
}

export function expectedPartBytes(sizeBytes: number, partSizeBytes: number, partNumber: number): number {
  const totalParts = Math.ceil(sizeBytes / partSizeBytes);
  if (partNumber < totalParts) return partSizeBytes;
  const rest = sizeBytes - partSizeBytes * (totalParts - 1);
  return rest;
}

export function mapUploadError(status: number, code: string | null): UploadErrorCode {
  switch (code) {
    case "unsupported_file_type":
    case "kind_extension_mismatch":
    case "invalid_file_signature":
    case "invalid_file_size":
    case "empty_upload":
      return "unsupported_type";
    case "file_too_large":
    case "size_cap_exceeded":
    case "part_too_large":
      return "too_large";
    case "draft_size_exceeded":
    case "insufficient_disk_space":
      return "draft_full";
    case "kind_limit_exceeded":
      return "kind_limit";
    case "rate_limited":
      return "rate_limited";
    default:
      break;
  }
  if (status === 429) return "rate_limited";
  if (status === 413) return "too_large";
  if (status === 0 || status >= 500) return "network";
  if (status === 409 || status === 403) return "rejected";
  return "unknown";
}

/** Retry on transport trouble and 5xx; a 4xx refusal is final. */
function isRetryable(status: number): boolean {
  return status === 0 || status === 408 || status === 429 || status >= 500;
}

// ---------------------------------------------------------------------------
// Browser transports
// ---------------------------------------------------------------------------

export const browserTransport: UploadTransport = {
  async postJson(url, body, signal) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json" },
      body: JSON.stringify(body),
      credentials: "same-origin",
      cache: "no-store",
      signal,
    });
    let parsed: Record<string, unknown> | null = null;
    try {
      const data: unknown = await res.json();
      parsed = data && typeof data === "object" && !Array.isArray(data) ? (data as Record<string, unknown>) : null;
    } catch {
      parsed = null;
    }
    return { status: res.status, body: parsed };
  },
  putPart(url, headers, blob, onProgress, signal) {
    // XHR, not fetch: browsers report upload progress only through XHR.
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open("PUT", url, true);
      for (const [name, value] of Object.entries(headers)) {
        // The browser sets Content-Length and Host itself.
        if (/^(content-length|host)$/i.test(name)) continue;
        xhr.setRequestHeader(name, value);
      }
      xhr.upload.onprogress = (e) => {
        if (e.lengthComputable) onProgress(e.loaded);
      };
      xhr.onload = () => resolve({ status: xhr.status, etag: xhr.getResponseHeader("ETag") });
      xhr.onerror = () => resolve({ status: 0, etag: null });
      xhr.ontimeout = () => resolve({ status: 0, etag: null });
      xhr.onabort = () => reject(new DOMException("Aborted", "AbortError"));
      const onAbort = () => xhr.abort();
      if (signal.aborted) {
        reject(new DOMException("Aborted", "AbortError"));
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      xhr.send(blob);
    });
  },
};

export function localSessionStore(storage: Storage | null): SessionStore {
  const name = (fp: string) => `mirasa:upload:${fp}`;
  return {
    load(fp) {
      try {
        const raw = storage?.getItem(name(fp));
        if (!raw) return null;
        const s = JSON.parse(raw) as UploadSession;
        return typeof s?.uploadId === "string" && typeof s.assetId === "string" && s.parts && typeof s.parts === "object" ? s : null;
      } catch {
        return null;
      }
    },
    save(fp, session) {
      try {
        storage?.setItem(name(fp), JSON.stringify(session));
      } catch {
        /* quota or blocked storage: resume still works in memory */
      }
    },
    clear(fp) {
      try {
        storage?.removeItem(name(fp));
      } catch {
        /* ignore */
      }
    },
  };
}

export const memorySessionStore = (): SessionStore => {
  const map = new Map<string, UploadSession>();
  return {
    load: (fp) => map.get(fp) ?? null,
    save: (fp, s) => void map.set(fp, s),
    clear: (fp) => void map.delete(fp),
  };
};

// ---------------------------------------------------------------------------
// The uploader
// ---------------------------------------------------------------------------

export type MultipartUploadOptions = {
  draftId: string;
  file: File | Blob & { name: string; lastModified?: number; type?: string };
  kind: MediaKind;
  transport?: UploadTransport;
  sessions?: SessionStore;
  onChange?: (snapshot: UploadSnapshot) => void;
  concurrency?: number;
  maxAttempts?: number;
  backoffMs?: (attempt: number) => number;
  sleep?: (ms: number) => Promise<void>;
};

class UploadStop extends Error {
  constructor(
    readonly code: UploadErrorCode,
    readonly retryable: boolean,
  ) {
    super(code);
  }
}

export class MultipartUpload {
  readonly draftId: string;
  readonly kind: MediaKind;
  readonly file: MultipartUploadOptions["file"];
  private readonly transport: UploadTransport;
  private readonly sessions: SessionStore;
  private readonly onChange?: (s: UploadSnapshot) => void;
  private readonly concurrency: number;
  private readonly maxAttempts: number;
  private readonly backoffMs: (attempt: number) => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly fingerprint: string;
  private session: UploadSession | null = null;
  private inflight = new Map<number, number>();
  private controller: AbortController | null = null;
  private running: Promise<void> | null = null;
  private snapshot: UploadSnapshot;

  constructor(options: MultipartUploadOptions) {
    this.draftId = options.draftId;
    this.kind = options.kind;
    this.file = options.file;
    this.transport = options.transport ?? browserTransport;
    this.sessions = options.sessions ?? memorySessionStore();
    this.onChange = options.onChange;
    this.concurrency = Math.max(1, Math.min(options.concurrency ?? 3, 6));
    this.maxAttempts = Math.max(1, options.maxAttempts ?? 4);
    this.backoffMs = options.backoffMs ?? ((attempt) => Math.min(8000, 500 * 2 ** (attempt - 1)));
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.fingerprint = fileFingerprint(this.draftId, this.file);
    this.snapshot = { phase: "queued", loadedBytes: 0, totalBytes: this.file.size, percent: 0, error: null, assetId: null };
  }

  get state(): UploadSnapshot {
    return this.snapshot;
  }

  /** Starts, or resumes after a failure or pause, keeping finished parts. */
  start(): Promise<void> {
    if (this.running) return this.running;
    if (this.snapshot.phase === "done" || this.snapshot.phase === "cancelled") return Promise.resolve();
    this.running = this.run().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** Pauses in-flight transfers; `start()` resumes from the next missing part. */
  pause(): void {
    if (this.snapshot.phase !== "uploading") return;
    this.controller?.abort();
    this.emit({ phase: "paused" });
  }

  /** Aborts on the server and forgets the session. */
  async cancel(): Promise<void> {
    this.controller?.abort();
    const s = this.session;
    this.sessions.clear(this.fingerprint);
    this.emit({ phase: "cancelled", error: null });
    if (!s) return;
    try {
      await this.transport.postJson("/api/uploads/multipart/abort", {
        draftId: s.draftId,
        assetId: s.assetId,
        uploadId: s.uploadId,
        key: s.key,
      });
    } catch {
      /* the server's abandoned-upload sweep cleans up */
    }
  }

  private emit(patch: Partial<UploadSnapshot>): void {
    const next = { ...this.snapshot, ...patch };
    next.percent = next.totalBytes > 0 ? Math.min(100, Math.floor((next.loadedBytes / next.totalBytes) * 100)) : 0;
    this.snapshot = next;
    this.onChange?.(next);
  }

  private loadedBytes(): number {
    const s = this.session;
    if (!s) return 0;
    let total = 0;
    for (const n of Object.keys(s.parts)) total += expectedPartBytes(this.file.size, s.partSizeBytes, Number(n));
    for (const v of this.inflight.values()) total += v;
    return Math.min(total, this.file.size);
  }

  private async run(): Promise<void> {
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.emit({ phase: "uploading", error: null });
    try {
      if (!this.session) this.session = this.sessions.load(this.fingerprint) ?? (await this.create(signal));
      this.emit({ assetId: this.session.assetId, loadedBytes: this.loadedBytes() });
      await this.uploadParts(this.session, signal);
      if (signal.aborted) return;
      this.emit({ phase: "completing", loadedBytes: this.file.size });
      await this.complete(this.session, signal);
      this.sessions.clear(this.fingerprint);
      this.emit({ phase: "done", loadedBytes: this.file.size });
    } catch (error) {
      if (signal.aborted || (error instanceof DOMException && error.name === "AbortError")) return;
      const stop = error instanceof UploadStop ? error : new UploadStop("network", true);
      if (!stop.retryable) {
        // The server refused this session: forget it so a retry starts clean.
        this.sessions.clear(this.fingerprint);
        if (stop.code === "rejected") this.session = null;
      }
      this.emit({ phase: "failed", error: stop.code, loadedBytes: this.loadedBytes() });
    } finally {
      this.inflight.clear();
    }
  }

  private async post(url: string, body: unknown, signal: AbortSignal): Promise<Record<string, unknown>> {
    for (let attempt = 1; ; attempt++) {
      let res: { status: number; body: Record<string, unknown> | null };
      try {
        res = await this.transport.postJson(url, body, signal);
      } catch (error) {
        if (signal.aborted) throw error;
        res = { status: 0, body: null };
      }
      if (res.status >= 200 && res.status < 300 && res.body?.ok === true) return res.body;
      const code = typeof res.body?.error === "string" ? res.body.error : null;
      if (!isRetryable(res.status) || attempt >= this.maxAttempts) {
        throw new UploadStop(mapUploadError(res.status, code), isRetryable(res.status));
      }
      await this.sleep(this.backoffMs(attempt));
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
    }
  }

  private async create(signal: AbortSignal): Promise<UploadSession> {
    const body = await this.post(
      "/api/uploads/multipart/create",
      {
        draftId: this.draftId,
        kind: this.kind,
        filename: this.file.name,
        contentType: contentTypeFor(this.file),
        sizeBytes: this.file.size,
      },
      signal,
    );
    const assetId = typeof body.assetId === "string" ? body.assetId : null;
    const uploadId = typeof body.uploadId === "string" ? body.uploadId : null;
    const key = typeof body.key === "string" ? body.key : null;
    const partSizeBytes = typeof body.partSizeBytes === "number" && body.partSizeBytes > 0 ? body.partSizeBytes : DEFAULT_UPLOAD_LIMITS.partSizeBytes;
    if (!assetId || !uploadId || !key) throw new UploadStop("unknown", false);
    const session: UploadSession = {
      draftId: typeof body.draftId === "string" ? body.draftId : this.draftId,
      assetId,
      uploadId,
      key,
      partSizeBytes,
      totalParts: Math.ceil(this.file.size / partSizeBytes),
      parts: {},
    };
    this.sessions.save(this.fingerprint, session);
    return session;
  }

  private async uploadParts(s: UploadSession, signal: AbortSignal): Promise<void> {
    const pending: number[] = [];
    for (let n = 1; n <= s.totalParts; n++) if (!s.parts[n]) pending.push(n);
    let cursor = 0;
    const worker = async () => {
      while (cursor < pending.length && !signal.aborted) {
        const partNumber = pending[cursor++];
        await this.uploadPart(s, partNumber, signal);
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, pending.length) }, worker));
  }

  private async uploadPart(s: UploadSession, partNumber: number, signal: AbortSignal): Promise<void> {
    const start = (partNumber - 1) * s.partSizeBytes;
    const length = expectedPartBytes(this.file.size, s.partSizeBytes, partNumber);
    const blob = this.file.slice(start, start + length);
    for (let attempt = 1; ; attempt++) {
      // A presigned URL lives five minutes; sign per attempt.
      const signed = await this.post(
        "/api/uploads/multipart/sign-part",
        { draftId: s.draftId, assetId: s.assetId, uploadId: s.uploadId, key: s.key, partNumber, contentLength: length },
        signal,
      );
      const url = typeof signed.url === "string" ? signed.url : null;
      const headers = signed.headers && typeof signed.headers === "object" ? (signed.headers as Record<string, string>) : {};
      if (!url) throw new UploadStop("unknown", false);
      this.inflight.set(partNumber, 0);
      const put = await this.transport.putPart(
        url,
        headers,
        blob,
        (loaded) => {
          this.inflight.set(partNumber, Math.min(loaded, length));
          this.emit({ loadedBytes: this.loadedBytes() });
        },
        signal,
      );
      this.inflight.delete(partNumber);
      if (put.status >= 200 && put.status < 300 && put.etag) {
        s.parts[partNumber] = put.etag;
        this.sessions.save(this.fingerprint, s);
        this.emit({ loadedBytes: this.loadedBytes() });
        return;
      }
      if (signal.aborted) throw new DOMException("Aborted", "AbortError");
      // Any PUT failure (dropped link, expired signature, missing ETag) is retried
      // with a fresh signature; a session the server no longer accepts stops at
      // sign-part with a final 4xx instead.
      if (attempt >= this.maxAttempts) throw new UploadStop("network", true);
      await this.sleep(this.backoffMs(attempt));
    }
  }

  private async complete(s: UploadSession, signal: AbortSignal): Promise<void> {
    const parts = Object.entries(s.parts)
      .map(([n, etag]) => ({ partNumber: Number(n), etag }))
      .sort((a, b) => a.partNumber - b.partNumber);
    await this.post(
      "/api/uploads/multipart/complete",
      { draftId: s.draftId, assetId: s.assetId, uploadId: s.uploadId, key: s.key, parts },
      signal,
    );
  }
}

export function formatBytes(bytes: number, locale: string): string {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${new Intl.NumberFormat(locale, { maximumFractionDigits: i >= 2 ? 1 : 0 }).format(value)} ${units[i]}`;
}
