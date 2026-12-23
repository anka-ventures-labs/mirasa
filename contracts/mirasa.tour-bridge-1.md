# `mirasa.tour/1` — Host ↔ Framed Godot Web Tour Bridge Protocol

- **Status:** Normative v1
- **Applies to:** Next.js host (`app/src/components/tour/TourBridge`) and framed Godot Web HUD (`web/godot-controls.js`, `web/godot-hud.html`, `web/godot-hud.css`).
- **References:** `docs/APP_ARCHITECTURE_PLAN.md` §§4.1–4.7, `docs/HUD.md`.

---

## 1. Embedding & Isolation Invariants

1. **Separate origins.** The host runs on `APP_ORIGIN` (e.g. `https://mirasa.atumplatform.com`). The Godot Web tour runs in an `<iframe>` on a cookieless `TOURS_ORIGIN` (e.g. `https://mirasa-tours.atumplatform.com`).
2. **Standalone preservation.** If `window.parent === window`, the HUD MUST NOT initialize the bridge, MUST NOT fetch `/hosts.json`, and MUST NOT render the `#mira` button or supply CTA. Existing standalone tests (`aaa/godot-web-test.mjs`) run unchanged.
3. **No cross-origin DOM, no credentials, no chat payloads.** The protocol carries only navigation/control commands, state snapshots, and fixed UI event names. Never transmit cookies, auth tokens, raw URLs, user chat text, or PII over `postMessage`.
4. **Framing headers.**
   - Tour shell sends `Content-Security-Policy: frame-ancestors <APP_ORIGIN>`.
   - Host iframe sets `referrerpolicy="no-referrer"`.
   - Fullscreen is requested on the parent wrapper containing both the iframe and the Mira drawer, never on the iframe alone.

---

## 2. Envelope Format

Every `postMessage` payload in both directions MUST be a plain JSON-serializable object:

```ts
type BridgeEnvelope = {
  p: "mirasa.tour/1";     // exact protocol identifier
  t: string;              // message type
  id?: string;            // unique command correlation ID (required on all cmd.* and tour.ack)
  n?: string;             // cryptographic session nonce (REQUIRED on all messages except tour.hello)
  // ...type-specific payload fields
};
```

- Receivers MUST silently ignore any message where `p !== "mirasa.tour/1"` or where payload size exceeds 16 KiB.
- Receivers MUST reject unknown keys or malformed types on every message.

---

## 3. Handshake, Origin, Source & Nonce Rules

1. **Listener registration first.** The host registers its `window.addEventListener("message", ...)` handler BEFORE mounting the iframe. The tour shell registers its handler BEFORE posting `tour.hello`.
2. **Allowlist discovery.** When framed, the tour shell fetches `/hosts.json` from its own origin (`TOURS_ORIGIN`, short-cached outside the immutable bundle). `/hosts.json` returns `{ "origins": ["https://mirasa.atumplatform.com"] }`.
3. **Exact `targetOrigin` everywhere.** Neither side may ever call `postMessage(msg, "*")`. The shell posts `tour.hello` to each exact allowlisted origin in `/hosts.json`.
4. **Origin & source binding.**
   - Host accepts messages ONLY when `event.origin === TOURS_ORIGIN` AND `event.source === iframe.contentWindow`.
   - Tour accepts messages ONLY when `event.source === window.parent`, `event.origin !== "null"`, and `event.origin` is in `/hosts.json`'s exact `origins` list.
5. **Nonce issuance & binding.**
   - On receiving `tour.hello` from a mounted iframe instance, the host generates a fresh 128-bit+ random hex/base64url nonce `n` bound to that specific iframe mount and replies `host.ready` with exact `targetOrigin = TOURS_ORIGIN`.
   - If the shell retries `tour.hello` during startup (bounded retry window, e.g. every 250 ms up to 8 s), the host replies with the **same** nonce for that iframe instance.
   - Once the shell accepts `host.ready`, it locks `parentOrigin = event.origin` and `sessionNonce = msg.n`. All subsequent messages in BOTH directions MUST carry `n === sessionNonce` and match the locked origin and source window.
   - Destroying, navigating, or remounting the iframe invalidates the previous nonce immediately.
6. **Ready buffering.** The shell buffers `tour.ready` and its initial `tour.state` until BOTH the `host.ready` handshake AND Godot's `attachTour(command, specJson)` have completed. On remount, the host replays its active `cmd.pause` reasons after `tour.ready`.

---

## 4. Core v1 Messages (Required)

### 4.1 Tour → Host

| Type | Nonce `n` | Payload | Semantics |
|---|---|---|---|
| `tour.hello` | Omitted | `{ v: 1, engine: { name: "godot", version: string } }` | Initiates handshake. |
| `tour.ready` | Required | `{ views: Array<{ id: string, label: string }>, photos: Array<{ id: string, label: string, view: string \| null }> }` | Emitted once after both `host.ready` and `attachTour`. `views[i].id` is `unit.views[i][0]`; `photos[i].id` is the 64-hex SHA-256 from `photos/<sha256>.jpg`. |
| `tour.state` | Required | `{ view_id: string, period: 0 \| 1 \| 2 \| 3, lights: boolean, curtains: boolean, paused: boolean, pause_reasons: PauseReason[], map_open: boolean }` | Authoritative HUD state snapshot. Emitted on initial ready and on every state change (from `syncTour` or HUD handlers), throttled to ≤ 4/s while preserving the latest trailing state. |
| `tour.ui` | Required | `{ event: "mira_button" \| "cta_click" \| "photo_opened" \| "modal_open" \| "modal_close", photo_id?: string, modal?: "guide" \| "gallery" \| "viewer" }` | Fixed HUD UI signals. `cta_click` is only possible when `features.cta === true`; parent navigates/opens `/create`. |
| `tour.ack` | Required | `{ id: string, ok: boolean, error?: AckErrorCode }` | Response to every `cmd.*` message, echoing its `id`. |
| `tour.error` | Required | `{ code: "webgl_lost" \| "boot_failed" }` | Fatal renderer/loader fault; host falls back to gallery/video + retry. |

### 4.2 Host → Tour

| Type | Nonce `n` | Payload | HUD Mapping & Behavior |
|---|---|---|---|
| `host.ready` | Required | `{ n: string, locale: "vi" \| "en", features: { mira: boolean, cta: boolean } }` | Completes handshake; enables `#mira` and/or supply CTA in the HUD. |
| `cmd.pause` | Required | `{ id: string, reason: "chat-input" \| "host", on: boolean }` | Updates the HUD pause-reason set (§6). Calls `command("pause", now)` only on 0 ↔ 1 transitions and clears joystick/pointer capture on pause. |
| `cmd.jump` | Required | `{ id: string, view_id: string }` | Validates `view_id` against `unit.views`. If unknown, replies `tour.ack { ok: false, error: "unknown_view" }`. If a native `<select>` or HUD dialog is active, defers or closes overlays per host flow; otherwise calls `command("jump", idx)` and emits updated `tour.state`. Works while paused. |
| `cmd.open_photo` | Required | `{ id: string, photo_id: string }` | Validates 64-hex `photo_id` against `unit.photos`. If unknown, replies `tour.ack { ok: false, error: "unknown_photo" }`. Opens gallery + lightbox at matching photo. |
| `cmd.close_overlays` | Required | `{ id: string }` | Closes lightbox (`closeViewer()`), open modal (`close()`), and floor plan (`setMap(false)`) in order. |

---

## 5. Extended v1 Messages (Optional / Convenience)

Arbitrary state-setter messages (`cmd.set`) are **forbidden** because Godot's native `command()` API exposes lights and curtains as toggles rather than idempotent setters. The following typed messages are permitted extensions for richer tour/HUD telemetry and direct lighting/time controls:

### 5.1 Tour → Host (Extended)

| Type | Nonce `n` | Payload | Semantics |
|---|---|---|---|
| `tour.room` | Required | `{ view_id: string, previous_view_id: string \| null, index: number }` | Optional edge event emitted whenever the active room changes. `tour.state` remains the authoritative full snapshot. |
| `tour.action` | Required | `{ text: string \| null, visible: boolean }` | Optional edge event mirroring Godot's `showAction(text)` interactive prompt (`text: null, visible: false` when cleared). |

### 5.2 Host → Tour (Extended)

| Type | Nonce `n` | Payload | HUD Mapping & Behavior |
|---|---|---|---|
| `cmd.set_period` | Required | `{ id: string, period: 0 \| 1 \| 2 \| 3 }` | Sets time of day (`0` Morning, `1` Midday, `2` Sunset, `3` Night) via `command("period", period)`. Invalid period returns `tour.ack { ok: false, error: "invalid_period" }`. Emits updated `tour.state`. |
| `cmd.toggle_lights` | Required | `{ id: string }` | Toggles interior lights via `command("lights")` and emits updated `tour.state`. |
| `cmd.toggle_curtains` | Required | `{ id: string }` | Toggles curtains via `command("curtains")` if the unit has curtains (otherwise returns `tour.ack { ok: false, error: "unsupported_command" }`), and emits updated `tour.state`. |

---

## 6. Pause-Reason Set & Focus Rules

```ts
type PauseReason = "modal" | "chat-input" | "host" | "hidden" | "blur";
```

1. Movement/keyboard input in Godot is paused whenever `pauseReasons.size > 0`.
2. `command("pause", true)` fires only on `0 → 1` (releasing the touch stick and pointer capture first). `command("pause", false)` fires only on `1 → 0`.
3. Closing a HUD modal removes only `"modal"`; if `"chat-input"` or `"host"` is still active, the tour remains paused.
4. While host focus is active (`"chat-input"` or `"host"`), the HUD MUST suppress `focusGame()` (including on bubbling HUD clicks) so focus is never stolen from the parent chat drawer.
5. On explicit "Return to 3D tour" from the parent, the parent collapses the drawer, sends `cmd.pause { reason: "host", on: false }` and `cmd.pause { reason: "chat-input", on: false }`, and focuses the iframe.

---

## 7. Command Correlation, Deduplication & Error Codes

- Every `cmd.*` MUST include a unique non-empty `id` (e.g. UUID or monotonic `cmd_<n>` per session).
- The tour shell keeps a bounded set of recently processed command IDs (e.g. last 64) and deduplicates repeats by returning the cached `tour.ack` without re-executing toggles.
- The host applies a per-command ack timeout (default 3,000 ms). Unacked commands resolve as timeout errors and are never retried automatically for toggle commands.
- Allowed `AckErrorCode` values:
  - `"not_ready"` — command arrived before `attachTour` completed
  - `"unknown_view"` — `view_id` not in bundle's `unit.views`
  - `"unknown_photo"` — `photo_id` not in bundle's `unit.photos`
  - `"invalid_period"` — `period` not an integer in `0..3`
  - `"unsupported_command"` — command not supported by this unit/build (e.g. curtains absent)
  - `"busy"` — deferred/rejected because native `<select>` or blocking modal owns interaction
  - `"invalid_payload"` — schema validation failure

---

## 8. Host Effect Execution Guard

Mira never emits bridge commands in prose. Commands arrive only as validated `host` message parts (`kind: "tour.command"` with `effect_id`):
- Execute at most once per `effect_id`, only on fresh committed turns and explicit user action.
- Never auto-replay effects from loaded conversation history, retries, failed turns, or mismatched `bundle_sha256`.
- When the tour iframe is not yet running, render a user-gesture chip ("See {room} in 3D") that boots the tour on tap and dispatches `cmd.jump` after `tour.ready`; for `open_photo`, open the parent page's photo lightbox directly using the same `photo_id`.
