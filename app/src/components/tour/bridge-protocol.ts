/**
 * `mirasa.tour/1` host-side message validation (contracts/mirasa.tour-bridge-1.md).
 * Pure functions: no DOM, so they are unit-testable in Node.
 */

export const PROTOCOL = "mirasa.tour/1";
export const MAX_MESSAGE_BYTES = 16 * 1024;
export const ACK_TIMEOUT_MS = 3_000;

export type PauseReason = "modal" | "chat-input" | "host" | "hidden" | "blur";
export type HostPauseReason = "chat-input" | "host";
export type AckErrorCode =
  | "not_ready"
  | "unknown_view"
  | "unknown_photo"
  | "invalid_period"
  | "unsupported_command"
  | "busy"
  | "invalid_payload"
  | "timeout";

export type TourView = { id: string; label: string };
export type TourPhoto = { id: string; label: string; view: string | null };
export type TourState = {
  view_id: string;
  period: 0 | 1 | 2 | 3;
  lights: boolean;
  curtains: boolean;
  paused: boolean;
  pause_reasons: PauseReason[];
  map_open: boolean;
};

export type TourMessage =
  | { t: "tour.hello"; v: 1; engine: { name: string; version: string } }
  | { t: "tour.ready"; n: string; views: TourView[]; photos: TourPhoto[] }
  | ({ t: "tour.state"; n: string } & TourState)
  | {
      t: "tour.ui";
      n: string;
      event: "mira_button" | "cta_click" | "photo_opened" | "modal_open" | "modal_close";
      photo_id?: string;
      modal?: "guide" | "gallery" | "viewer";
    }
  | { t: "tour.ack"; n: string; id: string; ok: boolean; error?: AckErrorCode }
  | { t: "tour.error"; n: string; code: "webgl_lost" | "boot_failed" }
  | { t: "tour.room"; n: string; view_id: string; previous_view_id: string | null; index: number }
  | { t: "tour.action"; n: string; text: string | null; visible: boolean };

const VIEW_ID = /^[a-z0-9_]{1,64}$/;
const PHOTO_ID = /^[0-9a-f]{64}$/;
const NONCE = /^[A-Za-z0-9_-]{22,128}$/;
const CMD_ID = /^[A-Za-z0-9_-]{1,64}$/;
const PAUSE_REASONS: PauseReason[] = ["modal", "chat-input", "host", "hidden", "blur"];
const ACK_ERRORS: AckErrorCode[] = [
  "not_ready",
  "unknown_view",
  "unknown_photo",
  "invalid_period",
  "unsupported_command",
  "busy",
  "invalid_payload",
];
const UI_EVENTS = ["mira_button", "cta_click", "photo_opened", "modal_open", "modal_close"] as const;

const ALLOWED_KEYS: Record<TourMessage["t"], readonly string[]> = {
  "tour.hello": ["p", "t", "v", "engine"],
  "tour.ready": ["p", "t", "n", "views", "photos"],
  "tour.state": ["p", "t", "n", "view_id", "period", "lights", "curtains", "paused", "pause_reasons", "map_open"],
  "tour.ui": ["p", "t", "n", "event", "photo_id", "modal"],
  "tour.ack": ["p", "t", "n", "id", "ok", "error"],
  "tour.error": ["p", "t", "n", "code"],
  "tour.room": ["p", "t", "n", "view_id", "previous_view_id", "index"],
  "tour.action": ["p", "t", "n", "text", "visible"],
};

type Rec = Record<string, unknown>;

function isPlainObject(value: unknown): value is Rec {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function shortString(value: unknown, max = 200): value is string {
  return typeof value === "string" && value.length <= max;
}

export function messageSize(data: unknown): number {
  try {
    return JSON.stringify(data)?.length ?? Infinity;
  } catch {
    return Infinity;
  }
}

/** Returns the typed message or null. Never throws. */
export function parseTourMessage(data: unknown): TourMessage | null {
  if (!isPlainObject(data) || data.p !== PROTOCOL || typeof data.t !== "string") return null;
  if (messageSize(data) > MAX_MESSAGE_BYTES) return null;
  const t = data.t as TourMessage["t"];
  const allowed = ALLOWED_KEYS[t];
  if (!allowed) return null;
  if (Object.keys(data).some((k) => !allowed.includes(k))) return null;
  if (t !== "tour.hello" && !(typeof data.n === "string" && NONCE.test(data.n))) return null;
  const n = data.n as string;

  switch (t) {
    case "tour.hello": {
      const e = data.engine;
      if (data.v !== 1 || !isPlainObject(e)) return null;
      if (Object.keys(e).some((k) => k !== "name" && k !== "version")) return null;
      if (!shortString(e.name, 32) || !shortString(e.version, 32)) return null;
      return { t, v: 1, engine: { name: e.name, version: e.version } };
    }
    case "tour.ready": {
      if (!Array.isArray(data.views) || !Array.isArray(data.photos)) return null;
      if (data.views.length > 256 || data.photos.length > 512) return null;
      const views: TourView[] = [];
      for (const v of data.views) {
        if (!isPlainObject(v) || Object.keys(v).some((k) => k !== "id" && k !== "label")) return null;
        if (typeof v.id !== "string" || !VIEW_ID.test(v.id) || !shortString(v.label)) return null;
        views.push({ id: v.id, label: v.label });
      }
      const photos: TourPhoto[] = [];
      for (const p of data.photos) {
        if (!isPlainObject(p) || Object.keys(p).some((k) => !["id", "label", "view"].includes(k))) return null;
        if (typeof p.id !== "string" || !PHOTO_ID.test(p.id) || !shortString(p.label)) return null;
        if (!(p.view === null || (typeof p.view === "string" && VIEW_ID.test(p.view)))) return null;
        photos.push({ id: p.id, label: p.label, view: p.view as string | null });
      }
      return { t, n, views, photos };
    }
    case "tour.state": {
      const period = data.period;
      if (typeof data.view_id !== "string" || !VIEW_ID.test(data.view_id)) return null;
      if (period !== 0 && period !== 1 && period !== 2 && period !== 3) return null;
      for (const k of ["lights", "curtains", "paused", "map_open"]) if (typeof data[k] !== "boolean") return null;
      if (!Array.isArray(data.pause_reasons) || data.pause_reasons.length > 5) return null;
      if (data.pause_reasons.some((r) => !PAUSE_REASONS.includes(r as PauseReason))) return null;
      return {
        t,
        n,
        view_id: data.view_id,
        period,
        lights: data.lights as boolean,
        curtains: data.curtains as boolean,
        paused: data.paused as boolean,
        pause_reasons: data.pause_reasons as PauseReason[],
        map_open: data.map_open as boolean,
      };
    }
    case "tour.ui": {
      if (!UI_EVENTS.includes(data.event as (typeof UI_EVENTS)[number])) return null;
      if (data.photo_id !== undefined && !(typeof data.photo_id === "string" && PHOTO_ID.test(data.photo_id))) return null;
      if (data.modal !== undefined && !["guide", "gallery", "viewer"].includes(data.modal as string)) return null;
      return {
        t,
        n,
        event: data.event as (typeof UI_EVENTS)[number],
        photo_id: data.photo_id as string | undefined,
        modal: data.modal as "guide" | "gallery" | "viewer" | undefined,
      };
    }
    case "tour.ack": {
      if (typeof data.id !== "string" || !CMD_ID.test(data.id) || typeof data.ok !== "boolean") return null;
      if (data.error !== undefined && !ACK_ERRORS.includes(data.error as AckErrorCode)) return null;
      return { t, n, id: data.id, ok: data.ok, error: data.error as AckErrorCode | undefined };
    }
    case "tour.error": {
      if (data.code !== "webgl_lost" && data.code !== "boot_failed") return null;
      return { t, n, code: data.code };
    }
    case "tour.room": {
      if (typeof data.view_id !== "string" || !VIEW_ID.test(data.view_id)) return null;
      if (!(data.previous_view_id === null || (typeof data.previous_view_id === "string" && VIEW_ID.test(data.previous_view_id))))
        return null;
      if (!Number.isInteger(data.index) || (data.index as number) < 0) return null;
      return { t, n, view_id: data.view_id, previous_view_id: data.previous_view_id as string | null, index: data.index as number };
    }
    case "tour.action": {
      if (!(data.text === null || shortString(data.text, 300)) || typeof data.visible !== "boolean") return null;
      return { t, n, text: data.text as string | null, visible: data.visible };
    }
  }
  return null;
}

export function isValidViewId(id: string): boolean {
  return VIEW_ID.test(id);
}

export function isValidPhotoId(id: string): boolean {
  return PHOTO_ID.test(id);
}

/** 128-bit+ random nonce, base64url. */
export function createNonce(): string {
  const bytes = new Uint8Array(18);
  crypto.getRandomValues(bytes);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
