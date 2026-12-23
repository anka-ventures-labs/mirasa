# Mirasa logo concepts

Status: three concepts ready for the owner to choose from (2026-12-22). Nothing in the app uses them yet.

The brief: Mirasa is *miracle* + *casa*, and also *mi casa*. All three marks draw the same moment, a
doorway with the light on. Each uses a different architectural drawing: A is an elevation, B is a plan
and C is a perspective. Pitched-roof houses, chimneys and four-point sparkles were left out on purpose,
because property sites and AI products already share them.

**Recommendation: Concept A, The Lit Arch.**

Assets live outside git in `/Volumes/AtumRelease57/mirasa-work/brand-concepts/`. Start with
`mirasa-logo-board.png` (1600×1200) or `mirasa-logo-board@2x.png`.

## A. The Lit Arch (recommended)

**Idea.** Two archways side by side make a lowercase *m*. One is dark and one is lit, with light falling
across the floor in front of it. The arches are the casa and the light is the miracle. Of all the
doors, the lit one is yours: *mi casa*.

**Geometry.** 12 modules wide and 10 high. The walls are 2 modules, the openings 3, and each arch is a
true semicircle. The square left shoulder makes it read as an *m* instead of a bridge. The floor light
appears only on the full tile. Favicons and lockups leave it out.

**Colour.** Verdigris `#2c5a4e` (the app's existing `--color-accent`), paper `#f6f3ed` (`--color-paper`),
brass `#e0a84e`, floor light `#92934f`. On dark surfaces the tile lifts to `#33695b`.

**Wordmark.** Young Serif: sturdy enough to stand beside the thick arches.

**Watch for.** Colour separates brass from paper more than brightness does (1.9:1), so in one-colour
printing the lit arch must be shown as solid against an open one. At 16px the arch tops soften slightly.

## B. The Open Doors

**Idea.** On a floor plan, a door is drawn as a quarter circle showing its swing. Two doors opening away
from each other make a capital *M*, and light falls through the gap between them.

**Geometry.** One quarter circle, radius 6 modules, drawn four times: twice for the top of the M and
twice for the openings below. The centre foot is cut to 12 units so it never ends in a hairline.

**Colour.** Ink `#1c1b19`, paper `#f6f3ed`, brass `#e0a84e`. It inverts on dark surfaces, where the brass
deepens to `#c98a2e`.

**Wordmark.** Gloock: its sharp joins echo the points where the arcs meet.

**Watch for.** It is the most legible of the three as a letter and the strongest contrast (15.5:1), but
the door-swing idea needs explaining. Without the story it is a handsome M that could belong to
another kind of company.

## C. The Enfilade

**Idea.** An enfilade is a row of rooms with their doorways lined up. Three doorways step back to a
daylit last room, and the light runs out to meet you. This is what a Mirasa walkthrough feels like.

**Geometry.** Three nested doorways on one shared floor line, shifted right so the view has a direction.
Everything is straight-edged except for one 45° cut where the light spreads.

**Colour.** Walnut `#33211a`, fired clay `#743923`, terracotta `#bd6b36`, lamplight `#fbe6b4`. On dark
surfaces the outer walnut lifts to `#4b2d21`.

**Wordmark.** Be Vietnam Pro, a typeface designed for Vietnamese.

**Watch for.** It has no letter in it, so it depends on the wordmark until people know the brand. It
also needs its four tones, so it has no good one-colour version. On charcoal its tile edge nearly
disappears (1.4:1), though the lit doorway still stands out.

## Why A

1. **It says the name.** *Mi casa* is visible in the mark: two doors, and one of them is lit for you.
2. **It already belongs to the product.** It uses the app's accent and paper colours, so adopting it
   doesn't require a new palette.
3. **It gives the interface something to use.** The lit arch can stand alone, for example to mark a
   doorway in a tour or to stand for Mira.
4. **It is an initial and a picture at once.** B is mostly a letter and C is only a picture.

B is the runner-up. Choose it if a neutral, more formal look matters more than warmth.

## Size behaviour

All marks sit on a 512-unit box divided into 32-unit modules, so one module is one pixel at 16px.

| Asset | Size | Pixels per module | Notes |
| --- | --- | --- | --- |
| `favicon-16.png` | 16×16 | 1 | Extra. Rounded corners, transparent outside |
| `favicon-32.png` | 32×32 | 2 | Rounded corners, transparent outside |
| `oauth-120.png` | 120×120 | 7 | Opaque. The mark also fits inside a circular crop |
| `apple-touch-icon-180.png` | 180×180 | 11 | Opaque and square, because iOS rounds it |
| `icon-512.png` | 512×512 | 32 | Opaque |

The 120px and 180px files use a slightly different crop of `icon.svg` so that straight edges still land
on whole pixels. Every PNG is under 5 KB, well below Google's 1 MB limit. `icon-512.png` is not an
Android *maskable* icon; that needs an extra export with more margin.

Each folder also has `icon.svg`, `favicon.svg`, `lockup-light.svg` and `lockup-dark.svg`. The SVGs have
no external dependencies, and the wordmarks are outlines. "Light" and "dark" name the surface a lockup
sits on; the lockup backgrounds are transparent. Use lockups at 28px high or larger.

## Rebuild

```sh
cd /Volumes/AtumRelease57/mirasa-work/brand-concepts/_source
npm install
node build.mjs
```

Geometry, colours and kerning are all in `build.mjs`; the board is `board.html`. `CHROME` and
`PLAYWRIGHT` override the browser and Playwright paths. The assets were rendered with Playwright driving
the installed Google Chrome, because no Playwright-managed Chromium was present. The fonts are under the
SIL Open Font License 1.1, with licence texts in `_source/fonts/`.

## Verification

- Checked the board, the lockups enlarged, and the 16, 32 and 120px files at pixel level.
- Confirmed the dimensions, opacity and file size of every PNG, and that every SVG is well formed.

## Before adopting one

- Run a trademark and similar-logo search in Vietnam and other launch markets. None has been done.
- Copy the chosen folder into the repo so the brand doesn't depend on one external drive.
- Upload `oauth-120.png` in Google Auth Platform under Branding, then add the favicon, touch icon and
  header lockup to `app/`.
