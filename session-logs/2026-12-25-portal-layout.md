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

- **The address of the first listing is still `/p/zr3-1615`.** `POST /api/ops/listings/zr3-1615/rotate` exists since 22 December
  and was never run, because it cannot be undone. `redirect` keeps old links and the public unit. `gone` with `floor_band`
  hides the unit and kills old links. Before that, every public photo, the plan, the video and the tour have to be looked at for
  the unit, floor and stack. The owner decides.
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
- The exporter does not know the still yet. That belongs to `foundation/tools/still.py`, on the branch of pull request 9.
