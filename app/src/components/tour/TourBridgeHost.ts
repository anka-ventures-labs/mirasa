/**
 * Host side of `mirasa.tour/1` (contracts/mirasa.tour-bridge-1.md §§3, 4, 6, 7).
 *
 * One instance per iframe mount. The listener is registered in the constructor, i.e.
 * before the iframe `src` is set. Messages are accepted only when `event.origin` is
 * exactly the configured tours origin AND `event.source` is this iframe's window, and
 * (after the handshake) carry this mount's nonce. Every post uses the exact
 * `targetOrigin`; `"*"` is never used. `destroy()` invalidates the nonce.
 */
import {
  ACK_TIMEOUT_MS,
  PROTOCOL,
  createNonce,
  isValidPhotoId,
  isValidViewId,
  parseTourMessage,
  type AckErrorCode,
  type HostPauseReason,
  type TourMessage,
  type TourPhoto,
  type TourState,
  type TourView,
} from "./bridge-protocol";

export type AckResult = { ok: boolean; error?: AckErrorCode };

export type TourBridgeHandlers = {
  onReady?: (info: { views: TourView[]; photos: TourPhoto[] }) => void;
  onState?: (state: TourState) => void;
  onUi?: (event: Extract<TourMessage, { t: "tour.ui" }>) => void;
  onError?: (code: "webgl_lost" | "boot_failed") => void;
  onHello?: () => void;
};

export type TourBridgeOptions = {
  toursOrigin: string;
  locale: "vi" | "en";
  features: { mira: boolean; cta: boolean };
  /** Views known from the dossier; commands for other ids are refused locally. */
  knownViews?: readonly string[];
  knownPhotos?: readonly string[];
  handlers?: TourBridgeHandlers;
  ackTimeoutMs?: number;
  /** Injectable for tests. */
  win?: Window;
};

type Pending = { resolve: (r: AckResult) => void; timer: ReturnType<typeof setTimeout> };
type Queued = { t: string; payload: Record<string, unknown>; resolve: (r: AckResult) => void };

let seq = 0;

export class TourBridgeHost {
  private readonly opts: TourBridgeOptions;
  private readonly win: Window;
  private iframe: HTMLIFrameElement | null = null;
  private nonce: string | null = null;
  private ready = false;
  private destroyed = false;
  private views: TourView[] = [];
  private photos: TourPhoto[] = [];
  private readonly reasons = new Set<HostPauseReason>();
  private readonly pending = new Map<string, Pending>();
  private queue: Queued[] = [];
  private readonly listener = (event: MessageEvent) => this.onMessage(event);

  constructor(opts: TourBridgeOptions) {
    this.opts = opts;
    this.win = opts.win ?? window;
    this.win.addEventListener("message", this.listener);
  }

  /** Bind to the iframe element before its `src` is assigned. */
  attach(iframe: HTMLIFrameElement): void {
    this.iframe = iframe;
  }

  get isReady(): boolean {
    return this.ready;
  }

  get handshakeStarted(): boolean {
    return this.nonce !== null;
  }

  get activeReasons(): HostPauseReason[] {
    return [...this.reasons];
  }

  destroy(): void {
    this.destroyed = true;
    this.win.removeEventListener("message", this.listener);
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.resolve({ ok: false, error: "not_ready" });
    }
    this.pending.clear();
    for (const q of this.queue) q.resolve({ ok: false, error: "not_ready" });
    this.queue = [];
    this.nonce = null;
    this.ready = false;
    this.iframe = null;
  }

  private target(): Window | null {
    return this.iframe?.contentWindow ?? null;
  }

  private post(message: Record<string, unknown>): boolean {
    const target = this.target();
    if (!target || this.destroyed) return false;
    target.postMessage({ p: PROTOCOL, ...message }, this.opts.toursOrigin);
    return true;
  }

  private onMessage(event: MessageEvent): void {
    if (this.destroyed || !this.iframe) return;
    if (event.origin !== this.opts.toursOrigin || event.origin === "null") return;
    if (event.source === null || event.source !== this.iframe.contentWindow) return;
    const msg = parseTourMessage(event.data);
    if (!msg) return;

    if (msg.t === "tour.hello") {
      // Same nonce for retried hellos from this mount (§3.5).
      if (!this.nonce) this.nonce = createNonce();
      this.post({
        t: "host.ready",
        n: this.nonce,
        locale: this.opts.locale,
        features: { mira: this.opts.features.mira, cta: this.opts.features.cta },
      });
      this.opts.handlers?.onHello?.();
      return;
    }
    if (!this.nonce || msg.n !== this.nonce) return;

    switch (msg.t) {
      case "tour.ready": {
        if (this.ready) return;
        this.ready = true;
        this.views = msg.views;
        this.photos = msg.photos;
        // Replay host pause reasons after (re)mount (§3.6).
        for (const reason of this.reasons) this.sendRaw("cmd.pause", { reason, on: true });
        const queued = this.queue;
        this.queue = [];
        for (const q of queued) this.sendRaw(q.t, q.payload).then(q.resolve);
        this.opts.handlers?.onReady?.({ views: msg.views, photos: msg.photos });
        return;
      }
      case "tour.state":
        this.opts.handlers?.onState?.({
          view_id: msg.view_id,
          period: msg.period,
          lights: msg.lights,
          curtains: msg.curtains,
          paused: msg.paused,
          pause_reasons: msg.pause_reasons,
          map_open: msg.map_open,
        });
        return;
      case "tour.ui":
        this.opts.handlers?.onUi?.(msg);
        return;
      case "tour.ack": {
        const p = this.pending.get(msg.id);
        if (!p) return;
        clearTimeout(p.timer);
        this.pending.delete(msg.id);
        p.resolve(msg.error ? { ok: msg.ok, error: msg.error } : { ok: msg.ok });
        return;
      }
      case "tour.error":
        this.opts.handlers?.onError?.(msg.code);
        return;
      default:
        return;
    }
  }

  private nextId(): string {
    seq += 1;
    return `cmd_${seq}_${Math.random().toString(36).slice(2, 10)}`;
  }

  private sendRaw(t: string, payload: Record<string, unknown>): Promise<AckResult> {
    return new Promise((resolve) => {
      if (!this.ready || !this.nonce) {
        resolve({ ok: false, error: "not_ready" });
        return;
      }
      const id = this.nextId();
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, error: "timeout" });
      }, this.opts.ackTimeoutMs ?? ACK_TIMEOUT_MS);
      this.pending.set(id, { resolve, timer });
      if (!this.post({ t, id, n: this.nonce, ...payload })) {
        clearTimeout(timer);
        this.pending.delete(id);
        resolve({ ok: false, error: "not_ready" });
      }
    });
  }

  /** Queue until ready (latest command of a type wins), then send. */
  private send(t: string, payload: Record<string, unknown>): Promise<AckResult> {
    if (this.destroyed) return Promise.resolve({ ok: false, error: "not_ready" });
    if (this.ready) return this.sendRaw(t, payload);
    return new Promise((resolve) => {
      this.queue = this.queue.filter((q) => {
        if (q.t !== t) return true;
        q.resolve({ ok: false, error: "busy" });
        return false;
      });
      this.queue.push({ t, payload, resolve });
    });
  }

  /** Update a host pause reason; sent now if ready, replayed after ready otherwise. */
  setPause(reason: HostPauseReason, on: boolean): Promise<AckResult> {
    const had = this.reasons.has(reason);
    if (on) this.reasons.add(reason);
    else this.reasons.delete(reason);
    if (had === on) return Promise.resolve({ ok: true });
    if (!this.ready) return Promise.resolve({ ok: true });
    return this.sendRaw("cmd.pause", { reason, on });
  }

  jump(viewId: string): Promise<AckResult> {
    const known = this.opts.knownViews;
    if (!isValidViewId(viewId) || (known && !known.includes(viewId))) {
      return Promise.resolve({ ok: false, error: "unknown_view" });
    }
    if (this.ready && this.views.length && !this.views.some((v) => v.id === viewId)) {
      return Promise.resolve({ ok: false, error: "unknown_view" });
    }
    return this.send("cmd.jump", { view_id: viewId });
  }

  openPhoto(photoId: string): Promise<AckResult> {
    const known = this.opts.knownPhotos;
    if (!isValidPhotoId(photoId) || (known && !known.includes(photoId))) {
      return Promise.resolve({ ok: false, error: "unknown_photo" });
    }
    if (this.ready && this.photos.length && !this.photos.some((p) => p.id === photoId)) {
      return Promise.resolve({ ok: false, error: "unknown_photo" });
    }
    return this.send("cmd.open_photo", { photo_id: photoId });
  }

  closeOverlays(): Promise<AckResult> {
    return this.send("cmd.close_overlays", {});
  }
}
