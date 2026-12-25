# Portal layout, 25 December 2026

The owner did not like the layout and asked for the structure of a large Vietnamese property portal, with the 3D tour as the
main feature. They approved a mock-up, and asked for Mira as a visible chat window.

## What changed

- Home page: search box, listing cards with price, area and rooms, filters from four homes on. Listing page: tour first, contact box
  and Mira's chat beside it. `docs/PUBLIC_LISTING_PAGE.md` has the order and the rules.
- Mira was a card that opened a drawer. It is a chat window now, with the same conversation in the drawer. A new question goes to
  the top of the window with its answer under it. Before, the suggestions pushed a new answer out of sight.
- The old page labelled the poster "3D", although the engine only accepts a real photo as poster. The bundle has an optional
  `tour-still.jpg` for a picture from inside the tour, and only that gets the label.
- "ZR3-1615" was shown as the listing's code, which is the unit. The code is the short ID now, and is left out where there is none.
- Copy: 124 new strings per language, written by Gemini, used word for word. Serif font files are gone.

- Tried with a real tour inside the page, on desktop and phone. Coming from the home page, the header covered the top of the tour and
  its buttons on a laptop: the page scrolled the tour to the middle. It scrolls to its top now.
- The same thing still happened now and then. A browser keeps aligning with `#tour` until the page has loaded. The running tour is
  the same element without that id and its `scroll-mt`, so it slid under the header when it started before that. It keeps both now,
  which also gives the "Xem 3D" tab a target. Reproduced with a slowed processor: 2 of 6 visits before, none of 6 after.
- `app/public/home/`: three pictures from the browser version of the tour, built on 25 December.

## Taken from the portal, and not

Order of the page, search fields, one line of key numbers, contact box beside the content. Not its colours, words, pictures or
listings. Not shown, because we do not have them: number of views, similar listings, price history, ratings.

## Open

- The live bundle has no still yet. The next publication of ZR3-1615 brings it.

## Review by Codex Astra, and what came of it

Two findings blocked, both fixed: an owner's note could name the exact floor of a home that only shows its band (`privacy.ts` knows
floors now, in both languages), and every bundle with `tour-still.jpg` failed publication, because the site's list of allowed files
did not have it. The tool's own test had not asked the site. It does now.

Also fixed: a copy of a gallery photo passing as a still, places without a display text missing from search and titles, houses called
flats, square feet and dollars compared with metres and dong, a tour that ran on while somebody typed, an old room wish overruling a
newer one, and in the chat two questions at once, a retry that could be charged twice, and a question lost with an expired sign-in.
The last five are test T9 in `foundation/acceptance/bridge.mjs`. All new tests fail on the code before.

- A house gets the names of its place as title and no opening sentence, until there is copy for houses.
- A home priced in another currency matches no price band and sorts last.
- Not done: decoding a JPEG on the server before publication. It applies to every photo, not only the still, and all of them come from our own tool.
- The exporter learns to accept the still on the branch of pull request 9.

## The tour is a window, and the old address is closed

The owner looked at the preview and asked for two things.

- **The tour no longer runs between the header and the tabs.** It opens over the whole page on a computer too, as it already did on a
  phone. `TourStage.tsx` keeps the picture on the page and puts the running tour in a portal. T8 checks size, focus, Esc and the way
  back. T9 used the chat on the page while a tour ran, which is no longer possible: it checks that instead, and goes on after closing.
- **`/p/zr3-1615` answers 410 for good.** Done on the live site on 25 December with `rotate`, disposition `gone`, precision
  `floor_band`, after a database backup. Looked at before: all photos, the plan, the video second by second and the text in the tour's
  files. None names the unit, floor or stack. The listing has a generated address, a new short ID and a new media key, and was already
  the owner's. Checked after: old page and old media addresses are gone, the new page and its tour work, no text says the unit.
  Later publications of this home need `--slug` with the new address.
- Still true: this repository is public, and its folder and documents call the home by its unit.

Checks: 617 unit tests, lint, types, bridge suite T1 to T9.
