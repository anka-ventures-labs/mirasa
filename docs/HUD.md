# Godot Web tour HUD

The live Godot Web tour (desktop and mobile) is wrapped in an original game-style
HUD made of three files:

| File | Role |
| --- | --- |
| `web/godot-hud.html` | Markup fragment placed **inside** the exporter's `<div id="tour" hidden>`. It is not a full document. |
| `web/godot-hud.css` | Styles. Every rule is scoped under `#tour`. |
| `web/godot-controls.js` | Defines `window.attachTour`, which Godot calls once the scene is ready. |

The exporter inlines the HUD CSS, markup and script into Godot's own
shell. The player receives a photo manifest with sanitised JPEGs of the real
home. Render captures stay in the local build folder.

## Bridge contract

Godot to JS (unchanged plus `syncTour`):

- `attachTour(command, specJson, supportsLook = false)`: builds the HUD from the unit spec (`titles` or `title`, `views`, `bounds`, `mapInset`, `curtains`, `photos`).
- `showAction(text)`: shows or hides `#action`. Godot supplies the text. With a keyboard, a `F` keycap is prepended, so `textContent` is `"F" + " " + text`. Tests use `endsWith(text)`.
- `placePlayer(x, z, yaw)`: moves `#player` on the floor plan. Unchanged.
- `syncTour(period, lit, closed, viewIndex)` (**new**, Godot should call it on every state change, including keyboard E/C/L/1–9): the HUD mirrors Godot's state. Any argument may be `null` to leave it unchanged.

JS to Godot via `command(...)`:

- `use`, `map(on)`, `map(true, true)` for the plan from above, `jump(i)`, `move(x, y)`, `period(i)`, `curtains`, `lights`: otherwise unchanged.
- `look(dx, dy)` sends per-frame relative yaw and pitch in radians when the engine passes `true` as the third argument to `attachTour`. Positive X turns right and positive Y looks down. Two-argument exports silently ignore unknown commands, so they receive a relative canvas drag instead. The fallback scales pointer motion to the canvas backing resolution and separates mouse press and release to avoid object taps.
- `pause(on)` is `true` while any pause reason is active. Godot should ignore movement, look and key input while paused and clear held keys or motion. When a dialog has focus, key-up events never reach the canvas.

### Feel, sound and measuring

A player with `foundation/godot/feel_hooks.gd` adds these. An older player never calls `attachFeel`, and the HUD then
looks as it did before.

Godot to JS:

- `attachFeel(capsJson)`: once, after `attachTour`. Says which of walking by tap, sound and measuring exist, the plan's
  certainty and the furniture sizes. Shows `#sound`, `#measure` and the guide's extra rows.
- `measureState(json)`: the tape or the furniture ghost: distance, verdict, reasons. Drawn in `#ruler`.
- `showNotice(text)`: a short message in `#nudge`, such as `Open door first`. English in, translated by the HUD.
- `tourClips(kind, manifestJson, base64)`: the sound clips, as Ogg, or as WAV when the browser cannot decode Vorbis.
- `soundTick(x, y, z, yaw, room, bath, breeze, open)`, `soundEvent(name, x, y, z, trim, rate)` and
  `soundLoop(node, kind, on, x, y, z)`: what plays, and where. The HUD owns the one Web Audio graph. It starts with the
  first trusted gesture, tries again after a refusal, and every pause reason silences it at once. On an iPhone or iPad
  a silent clip loops beside it. Without a media element iOS files the page under background sound, which the silent
  switch mutes. `navigator.audioSession` would do, but WebKit ignores it in a frame of another origin. The price: other
  music on the phone stops while the tour's sound is on.

JS to Godot via `command(...)`:

- `tap(x, y)`: a tap or click on the canvas, as fractions. The HUD owns taps in a page (at most 10 CSS px of travel).
  Godot decides whether it was an object, the floor to walk to, or a point to measure.
- `measure(on)` and `tool(name, value)`: `tape`, `fit` with a preset id, `rotate`, `snap`, `clear`, `hide`.
  `#ruler` folds to one line (answer, rotate, unfold, close) with `#ruler-fold`, and on a phone also as soon as a
  finger touches the room or a stick. The page alone knows about that. The tape shows only in `tape`, the ghost in `fit`.
- `env(locale, reducedMotion)`: at the start and whenever either changes.
- `clips('ogg' | 'wav')`: asks for the sound clips in that form.

`N` mutes and `T` measures. The choice of mute is kept in `localStorage`. The `mirasa.tour/1` protocol did not change:
sound and measuring stay between the page and the player.

### The plan from above

`#map` and `M` lift the camera out of the room, in one movement, until the home lies there as an open model. The camera, the cut
and the gestures are Atum World's `camera/cutaway.gd`, for the Web and the Mac alike. The functions from `plan_setup` on at the end
of `foundation/godot/tour.gd` tell it about this home: rooms, colours, what belongs to the outside, where a tap may stand, and the page.

- **Who may.** `attachFeel` says `cutaway: true`. Without it the HUD shows the flat sheet, as it always did.
- **JS to Godot.** `command('map', true, true)` goes up. `command('map', true)` is the sheet with the visitor's dot, and
  `command('map', false)` is neither. Both go down when the model is up.
- **Godot to JS.** `planState(mode)`: the player itself has left the model, to `''` (a tap on a room, a jump) or to `'2d'` (somebody
  walks). `planRoom(roomId, x, y)`: the room under the pointer and where its name goes, as fractions, or `''`. Both come only on a
  change. While nobody touches the model there is no call at all, and no `placePlayer`.
- **In the model.** One finger or a held button turns it, from 42° to 86°. Two fingers, the wheel or a trackpad zoom, from the
  whole home to one room. A tap or click goes down to that spot, or to the room's own view where something stands in the way.
  Time, lights and curtains work as below. `W A S D` and arrows bring the camera down and show the walk on the sheet.
  Both touch sticks release capture and disappear in 3D. Their areas accept gestures on the model. The sticks return in 2D
  and in the room. Pausing clears gestures and freezes the lift. A host jump or close can still finish it while paused.
- **The cut** starts 60 cm below the ceiling and moves down to clear door heads and the lowest soffit by 3 cm.
  New builds with soffits include `plan.lowest_soffit` in metres. Older frames keep the ceiling and door calculation.
  A tap uses the floor's elevation. If the tapped spot and the room's view are both blocked, the player looks for a clear spot
  in that room and stays above if none exists. What is cut shows its inside flat,
  walls in ink and furniture in its own colour. Lamps on a cord and the landing go too. Sunlight still meets the whole home, so
  the light on the floors is the baked and the real one.
- **The visitor stays where they stand.** Each frame `stand()` gives the camera back to their eyes, `tour.gd` does what it always does,
  and `follow_plan()` then hands the eyes over and lets the plan put the camera on its way. So measuring, sitting and holding need no special case, but each ends before the lift.
- **Shaders** are made from those of the rooms at the first lift, with no sampler more. Below, the rooms have their own again.
- **Sharpness.** A cut has no smoothed rim. On an ordinary screen in a browser `ladder.gd` therefore draws the model finer than the
  canvas, within the budget that a Retina screen uses anyway (`on_refine`). The rooms get their own resolution back on exit.
- **`prefers-reduced-motion`**: there and back without the way.
- **The protocol is the same.** `tour.state.map_open` is `true` for the model and for the sheet. `cmd.close_overlays` and `cmd.jump`
  go down.

Pictures: `--capture DIR cutaway cutaway_top cutaway_night cutaway_top_night`, also `_morning` and `_sunset`, and `cutaway_at35` for a
share of the way. They are made only when named.

### Photos

`unit.photos` is an array of `{src, label, label_vi, view}`. `src` is a relative URL to a
**real photo of the home** (never a render), named by its digest. `view` is a
`unit.views` id. When `view` matches a view, the card and the lightbox show
**Jump to room**. With no photos, `#more` stays hidden. The legacy fallback to
rendered `shots/*.png` was removed on purpose.

## Element IDs

Plan: `#plan` has `data-mode` `3d` or `2d`. New are `#plan-mode` with `#plan-3d` and `#plan-2d`, `#plan-tip`, and `#plan-room`, the name over a room.

Feel and measuring: `#sound`, `#measure`, `#view-note` (caption of an illustrated view), `#ruler` with `#ruler-tape`, `#ruler-fit`, `#ruler-value`, `#ruler-tip`, `#ruler-presets`, `#ruler-snap`, `#ruler-rotate`, `#ruler-clear`, `#ruler-hide`, `#ruler-fold`, `#ruler-close` and the two certainty badges `#ruler-plan` and `#ruler-furniture`.

Kept: `#tour`, `#room` (native `<select>`, option text is the view id with `_` → space, so `ensuite`, `master alcove`, `shower` and others still match by label), `#map`, `#plan`, `#player`, `#pad`, `#stick`, `#action`, `#more`, `#gallery`, `#bar`, `#frames`, `#close`, `#time`, `#lights`, `#drape`.

Changed or new:

- `#title` replaces the anonymous `#tour strong`. The JS falls back to `#tour strong`.
- `#action` now lives in the fragment. The JS still creates it if it is missing.
- New: `#help` (Guide button), `#legend` (desktop "Press P for controls" chip), `#guide` and `#guide-close` (controls dialog), `#hint` (first-run hint), `#nudge` (contextual toast), `#photo-count`, `#viewer`, `#viewer-img`, `#viewer-cap`, `#viewer-prev`, `#viewer-next`, `#viewer-jump` and `#viewer-close` (photo lightbox).
- Framed-only (`mirasa.tour/1`, hidden by default in standalone mode): `#mira` (right-edge Mira drawer handle, enabled only after `host.ready` with `features.mira === true`) and `#guide-cta-wrap` / `#guide-cta` (shared guide footer supply CTA, enabled only after `host.ready` with `features.cta === true`).
- `#frames` now holds `figure > button.hud-shot > img` plus a caption with an optional `.hud-jump` button. `#frames img` still matches.
- `#scan` (3D scan link) is gone from the Godot HUD.

## Behaviour

- **Input mode.** `#tour[data-input]` is set to `touch` or `kb` from `(hover:none) and (pointer:coarse)`, then follows the last pointer type or key press. Touch mode shows both sticks and the touch guide and hides keycaps. Keyboard mode hides both sticks and shows the `Press P for controls` chip.
- **Layout.** Map, Photos and Guide stay at top right. The map opens below the title on the left, clear of Mira. The action prompt sits above the bottom row and yields to the open controls panel.
- **Controls.** The bottom-right desktop launcher (`#dock-toggle`) shows the current room from `syncTour` even while collapsed. On touch it sits between the sticks. The floating `#dock-panel` keeps the native room picker and the same Lights, Curtains and Time controls. A room jump, outside press, second launcher press or Escape closes the panel and returns focus to the canvas. Tab from the launcher reaches the picker.
- **Two thumbs.** The 112 px walk stick (`#pad`) and 88 px eye-marked look stick (`#look-pad`, `#look-stick`) capture separate pointers. Hold the right stick to keep turning at up to 1.85 rad/s horizontally and 1.25 rad/s vertically. Release, cancellation, lost capture, blur, keyboard mode or pause stops it. The open canvas still receives swipe input.
- **First-run hint.** About 1.4 s after load, if `localStorage['mirasa.hud.hinted']` is unset: `WASD to walk · Drag or arrows to look · F to interact` plus `Press P for controls`, or on touch `Left stick to walk · Swipe right to look · Tap to interact` plus `Tap ? for controls`. It fades out 1.8 s after the visitor starts moving, after 9 s, or when a dialog opens. Storage access is wrapped in try/catch.
- **Contextual nudges.** At most one at a time, each once per session, auto-hiding after 4.2 s. The first is **Night with lights off**: `E Toggle lights` (touch: `Tap Lights to switch them on`). The second is **entering a room that has original photos**: `Original Photos of <Room>`, which opens the gallery at that photo when clicked. The third is the **first action prompt on touch**.
- **Keys handled by the HUD.** `P` or `?` toggles the guide. `P` is stopped before Godot sees it. `M` toggles the plan. `Esc` closes, in order, the lightbox, then the dialog, then the controls panel, then the map. Lightbox `←`/`→` page through photos. `Tab` is trapped inside open dialogs. The native picker owns typing and arrow keys. Escape closes the panel when delivered to the HUD. Closing a dialog returns focus to the canvas unless host focus (`chat-input` or `host`) is active.
- **Pause-reason set.** Movement and look input in Godot pause whenever any reason is active (`modal`, `chat-input`, `host`, `hidden`, `blur`). `command('pause', on)` fires only on `0 ↔ 1` transitions; entering pause immediately clears both sticks and releases pointer capture. Closing a modal removes only `modal`, so an active host chat pause remains paused until the parent clears it.

## Framed `mirasa.tour/1` bridge

Normative protocol: `contracts/mirasa.tour-bridge-1.md`.

- **Standalone preservation.** When `window.parent === window`, the bridge never initializes, never fetches `/hosts.json`, posts zero messages, and keeps `#mira` and `#guide-cta-wrap` hidden.
- **Discovery & trust.** When framed (`window.parent !== window`), `web/godot-controls.js` registers its `message` listener before fetching `/hosts.json` from the tour's own origin (failing closed if missing, invalid, or wildcard). It posts `tour.hello` to each exact allowlisted origin (never `"*"`) with bounded 250 ms retries up to 8 s, locks `parentOrigin` and the 128-bit+ session nonce from `host.ready`, and ignores/rejects any wrong-origin, wrong-source, wrong-nonce, oversized (>16 KiB), or extra-key message.
- **Ready buffering.** `tour.ready` (ordered `views` and 64-hex SHA-256 `photos`) and the initial `tour.state` buffer until both `host.ready` and Godot's `attachTour` have completed, supporting either arrival order.
- **Commands & deduplication.** Handles `cmd.pause`, `cmd.jump`, `cmd.open_photo`, `cmd.close_overlays`, `cmd.set_period`, `cmd.toggle_lights`, and `cmd.toggle_curtains` with strict schema/ID validation, bounded 64-entry command-ID deduplication, and `tour.ack` (`ok: true` or typed `error`: `not_ready`, `unknown_view`, `unknown_photo`, `invalid_period`, `unsupported_command`, `busy`, `invalid_payload`).
- **Events.** Emits throttled `tour.state` (≤ 4/s with trailing latest snapshot), `tour.ui` (`mira_button`, `cta_click`, `photo_opened`, `modal_open`, `modal_close`), `tour.room`, `tour.action`, and `tour.error` (`webgl_lost` on `webglcontextlost`, `boot_failed` on malformed spec). Localized copy for `#mira` and `#guide-cta` follows `host.ready.locale` (`vi` / `en`) from `contracts/copy.json`.
- **Mira.** In a live listing the right-edge handle takes over from the stage toolbar after handshake. `tour.ui` with `mira_button` toggles the host drawer. It docks on the right at 900 px and wider, and overlays the right side of the stage on smaller screens. Page-only chat keeps its bottom sheet. Opening adds `host`, focusing the composer adds `chat-input`. Close, Escape, Return to 3D tour and the mobile backdrop use the same return path. The host focuses the iframe and the HUD restores canvas focus when other pause reasons clear. No conversation text crosses the bridge.
- **Locked copy.** The guide and hint text follow the locked Neon copy exactly. The `—` separators in the guide are kept in `textContent` but visually replaced by column layout.
- Respects `prefers-reduced-motion` and safe-area insets, and has no horizontal scroll at 390 px.

## Checking the HUD

Run `npm ci --prefix foundation` once, and `npm ci --prefix app` for T8. Google Chrome must be installed.

```sh
node foundation/acceptance/bridge.mjs                       # the page alone, with a mock engine: T1 to T8
node foundation/acceptance/live.mjs "$BUILD"                # with a real export
node foundation/acceptance/feel.mjs "$BUILD" --only=framed  # taps, sound, measuring, words
```

`foundation/verify.py` runs all of them. T8 mounts TourStage, MiraRoot, MiraDrawer and Tailwind from the checkout with
fixture props and a signed-out account.

- Mobile (390×844) checks simultaneous CDP touches, sustained look, pause during a drag, release, canvas hit testing, target separation, launcher state and drawer dismissal.
- Desktop (1280×800) checks keyboard mode, layered Escape, P and M, the right-hand toggle, chat focus, pause reasons and canvas focus after closing.
- Set `MIRASA_HUD_EXPORT` to a `BUILD/godot` folder to replay T8 with that export. Set `MIRASA_HUD_SHOTS` to a folder for its pictures.
- Physical iOS Safari and Android Chrome remain a manual check.

The plan from above has its own three:

```sh
python -m unittest tests.test_cutaway       # our shaders cut in both renderers, names. No build needed
godot --path "$BUILD/MirasaAAA" --fixed-fps 60 --disable-vsync --script "$PWD/tests/cutaway_check.gd"  # every room, before and after
node tests/cutaway_web.mjs "$BUILD"         # desktop, phone, framed and reduced motion. Pictures in BUILD/cutaway-shots
```

Add `--rendering-method gl_compatibility` for the renderer of the Web, and `-- --reduced-motion` for that case. Name a part
(`desktop`, `mobile`, `framed`, `calm`) after the build to run only that.

## What the bridge suite covers

Verified locally in Playwright (Chrome) across distinct loopback origins (`http://127.0.0.1:<hostPort>` framing `http://localhost:<tourPort>`, plus an unauthorized origin `http://127.0.0.1:<evilPort>`) and against `app/src/components/tour/TourBridgeHost.ts` + `bridge-protocol.ts`:

- **Standalone mode** (`window.parent === window`): zero `/hosts.json` fetches, `#mira` and `#guide-cta-wrap` hidden, mobile `390×844` swipe-to-look canvas hit-test and desktop keyboard flows pass.
- **Handshake reorder**: both `host.ready` before `attachTour` (including `not_ready` ack for early commands) and `attachTour` before `host.ready` (hello retry + flush) succeed with locked `vi`/`en` labels.
- **Security**: wrong origin, wrong source (same-origin sibling frame), wrong nonce, duplicate `host.ready`, >16 KiB payloads, extra keys, and fail-closed `/hosts.json` (`404` and wildcard) are rejected/ignored.
- **Nested pause & input**: simultaneous stick drags and held keys clear on pause; modal open + `cmd.pause("chat-input", true)` + modal close stays paused and suppresses `focusGame()` until `cmd.pause("chat-input", false)` + iframe focus.
- **Commands & layout**: valid/unknown `cmd.jump` and `cmd.open_photo`, `busy` during modal, `cmd.close_overlays`, `cmd.set_period`, `cmd.toggle_lights` (with duplicate-ID dedupe), `cmd.toggle_curtains` (and `unsupported_command` when absent), `tour.room`, `tour.action`, `webgl_lost`, and `390×844` framed swipe-to-look canvas hit-test with non-overlapping ≥44 px tool buttons all pass with zero console or page errors.
