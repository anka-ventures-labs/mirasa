# Mistakes already made once

Each of these reached a build. The check in the last line of each entry now catches it. If a check fails, start with
its entry. Gate IDs are explained at the top of `foundation/verify.py`.

## Shape and hand

### 1. The vase without an inside
- **Symptom:** a held vase shows the floor through its mouth.
- **Cause:** an open, single-sided lathe profile. Its back faces are not drawn.
- **Check:** S1 to S5 on the exported triangles, W6 in the player. Use the kit's vessels. `assembly` parts are solid.

### 2. The shelf at the wrong end
- **Symptom:** a wardrobe's open return stands away from the door instead of beside it.
- **Cause:** one fixed side for a feature that depends on the room. A footprint check accepts either end.
- **Check:** explicit `mirror_x` and `anchors`. H1 to H4 compare the built vertices with the landmark.

### 3. The mirrored bathroom
- **Symptom:** the drain, or the order of basin, toilet and shower, is mirrored.
- **Cause:** one reflection of the whole fixture was thought to settle every feature.
- **Check:** one anchor and one evidence row for drain, handset and door each. H2.

### 14. The stack from the unit's digits
- **Symptom:** a wrong plan that almost fits.
- **Cause:** the last digits of the unit number were read as the stack on the sheet.
- **Check:** Phase 1 step 4 and the identity stop condition. No script can catch this one.

### 15. Too few frames
- **Symptom:** the turn through a doorway goes the wrong way, and everything behind it is mirrored.
- **Cause:** one frame every four seconds. A quarter turn fits between two frames.
- **Check:** the dense doorway strips of `pipeline/extract.py`. Phase 2 step 2.

### 16. A cluster taken for a room
- **Symptom:** a room far too large, or two rooms in one.
- **Cause:** the bounding box of a tracking cluster was used as the room's shape. A cluster can span rooms.
- **Check:** `evidence-rules.md`, Scale. B2 catches the overlaps that follow.

### 17. The mirror that became a door
- **Symptom:** an extra opening on a bathroom or hall wall.
- **Cause:** a mirror shows the way back.
- **Check:** mark mirrors first. Phase 2 step 4. B2 fails when nothing is behind the opening.

## Light and picture

### 4. Striped evening sun
- **Symptom:** hatched sunlight on shaded walls at sunset.
- **Cause:** the soft-shadow search looked through 130 m of depth and found nothing indoors.
- **Check:** the runtime uses filtered cascades. Never give the sun an angular size. The first view at sunset is in
  the contact sheets (W10).

### 5. Dark wedges in the corners
- **Symptom:** blotches where a ceiling meets a wall and along skirting.
- **Cause:** light rays started on the face of the neighbouring solid.
- **Check:** L4 for dark seams, L5 for steps between neighbours.

### 6. Too dark, then black
- **Symptom:** the web build is two stops too dark, or a room turns black after another view.
- **Cause:** the compatibility renderer changes the shader's output, and a `mix` evaluated an undefined `pow`.
- **Check:** L6 in Chrome, L7 on both renderers, and captures from both.

### 7. The dead mirror
- **Symptom:** a black or frozen mirror in the browser.
- **Cause:** only the first mirror was live.
- **Check:** W7 visits every mirror.

### 8. The black tap
- **Symptom:** taps and handles are black in the browser.
- **Cause:** metal shows only reflections, and there were none.
- **Check:** W7. Each room has a baked reflection box.

### 19. Tile that looks cracked
- **Symptom:** stone or tile reads as crazing.
- **Cause:** veins drawn along the contours of even noise.
- **Check:** choose the right material class and set `grain_deg` and `scale_m`. Compare with the photo (W10).

### 20. Cloth like sheet metal
- **Symptom:** a throw or a towel looks corrugated.
- **Cause:** ripples shorter than the cloth is thick.
- **Check:** use the kit's cloth, which has a shortest wavelength. Look at it in the sheets (W10).

### 22. The curtain that vanishes
- **Symptom:** close to a drawn curtain, the view outside shows through.
- **Cause:** the shader moves the cloth outside the box that decides whether it is drawn.
- **Check:** the margin test in `foundation/habitat/check.gd` (B4, step `actions`).

### 33. The curtain in the wrong room
- **Symptom:** a curtain drawn on a side wall hangs outside the window.
- **Cause:** the side of the cloth was signed in the wall's own frame, which is mirrored for a wall of constant x. The
  first homes only had curtains on walls of constant z.
- **Check:** the curtain's grip lies in front of its wall, and `foundation/habitat/check.gd` has to reach it (B4).

### 18. The view from somewhere else
- **Symptom:** the wrong towers outside the window.
- **Cause:** a map pin outside any building, or a wrong heading.
- **Check:** pass coordinates only for a confirmed building. Prefer a photographed view, reviewed under P4.

### 28. Finishes paler than the photo
- **Symptom:** the floor and the dark wood come out light and grey, though their numbers were measured.
- **Cause:** a varnished floor mirrors the sky, and the white that was marked stood in other light. One floor
  sampled at a red of 199 and belongs near 115.
- **Check:** `python -m foundation.materials.palette match` compares the render with the same photo, against the same
  wall. Take its number as advice: look at the sheet, and distrust it where the two neutrals are lit differently.

### 31. The right hand on the wrong shape
- **Symptom:** a wardrobe's shelves stand at the correct end but stick out 34 cm into the room. In the photo they are
  flush with its doors.
- **Cause:** reviews compared the side of every handed part and never its form, so each one passed.
- **Check:** look at each fixture beside its closest photo: outline, depth against its neighbours, count of doors and
  drawers, corners. `tests/test_fixture_handedness.py` keeps the shelf bay within the cabinet.

### 32. A window onto nothing
- **Symptom:** the loggia looks out to blank bright sky. The video shows a lake and a tower.
- **Cause:** the photographed view covered the front only, and the other openings fell back without a word.
- **Check:** P4 names every opening without a view. Film past louvres is enough: `align side` removes them.

### 34. The tower that stands twice
- **Symptom:** at the side of a window the same building appears again, the wrong way round.
- **Cause:** beyond the footage a strip is carried on by reflection, and the visitor can look further than the pan went.
- **Check:** look out of each window as far to both sides as its frame allows. Take the missing part from a pan at another
  window: one side may hold frames of several pans, and a `mask` with a first and last frame cuts the window's own frame
  out of them. Give a window that stands far from the others a side of its own.

### 29. A view outside that does not line up
- **Symptom:** neighbouring windows lie on the lawn, or the ground slides when the visitor walks along the rail.
- **Cause:** a guessed focal length. One cold start used 622 pixels for a video whose lens has about 830.
- **Check:** `python -m foundation.exterior.align`. Its grid has to lie on the real corners and slabs, and its tracking
  has to show one clear peak. Look at the picture, no gate measures this.

### 30. Shower glass like a blue sheet
- **Symptom:** in the Mac app a clear pane is milky and pale blue. The browser shows it clear.
- **Cause:** `glass` was drawn with its full colour, so every lamp in the room lit it as if it were frosted. The browser
  gives a pane few lamps and hid it.
- **Check:** the metal and web columns of the comparison sheets have to agree. The engine lets a clear pane tint and
  mirror, never scatter.

## Walking

### 21. Shut in by a door
- **Symptom:** after a door swings, the visitor cannot leave the spot.
- **Cause:** the guard tested the wrong footprint of the leaf.
- **Check:** the door sweep in `foundation/habitat/check.gd` (B4, step `actions`).

### 24. The label that stays behind
- **Symptom:** the room name does not follow the visitor.
- **Cause:** the room was only updated by jumps.
- **Check:** B5, step `walk`.

## Files and privacy

### 35. A post that the home does not have
- **Symptom:** a thin pillar stands from floor to ceiling, at the end of a counter or in a corner.
- **Cause:** two openings on one wall were traced a pixel or two apart, or an arch stops just short of its corner.
- **Check:** B1 refuses a piece of wall under 5 cm there. Let the openings meet, or end the arch in the corner.

### 9. Originals in the gallery
- **Symptom:** gallery files of several megabytes, with the place and time of the photo and a hidden depth picture.
- **Cause:** the owner's files were copied byte for byte.
- **Check:** sanitise first. P1 for metadata, P2 for names, G2 for size. The exporter refuses unclean photos.

### 10. The engine's logo
- **Symptom:** the engine's splash flashes before the tour.
- **Cause:** default splash and page artwork.
- **Check:** P6 in every pack, every page and the Mac project. `godot/project.godot` switches the picture off and sets the ground colour.

### 11. A render as the poster
- **Symptom:** a 3D picture is presented as a photo of the home.
- **Cause:** a convenient fallback.
- **Check:** P3 cuts the poster again from its real source and compares every byte.

### 12. The phone that reloads
- **Symptom:** the tab restarts or crashes on a phone.
- **Cause:** textures unpacked at run time ignore compression and fill the memory.
- **Check:** G1 counts what each pack uploads, G3 what the scene holds. Only a real phone proves it.

### 13. A first load of 54 MB
- **Symptom:** a long wait on a phone network.
- **Cause:** nobody promised that a server compresses the scene pack.
- **Check:** G2 measures the Brotli files and a real first visit.

### 36. A pack full of tiles
- **Symptom:** G1 and G2 fail in a home with many finishes, although nothing in it is large.
- **Cause:** every honed tile, stone and timber with a colour of its own gets three maps of its own. The normal maps weigh
  most, and they hardly compress.
- **Check:** let the tiles share one pale map in the palette's `maps` and tint it with each role's `base_rgb`. Give a
  polished stone `"relief": false`. `picture` maps have no relief anyway.

### 27. A tour that is silent on a phone
- **Symptom:** the sound button says on, the volume is up, and nothing is heard.
- **Cause:** two at once. An iPhone's silent switch mutes a page that only uses Web Audio. And the clips were mixed on
  paper: steps lay 25 dB under normal speech, mostly below what a phone's speaker can play.
- **Check:** `foundation/audio/synth.py` states levels at the ear and refuses a clip that cannot reach them. W5 listens
  through a model of a phone's speaker. `foundation/acceptance/iphone.py` runs the tour in an iPhone web view and reads
  which audio category iOS chose. Only a real phone proves it.

### 37. A loud hum in a shut home
- **Symptom:** a steady noise in every room, whatever the doors and windows do.
- **Cause:** the beds of `foundation/audio/synth.py` (ventilation, extractor, street) were set for a phone's speaker, which drops
  their low half. Headphones and a computer play all of it.
- **Check:** `test_a_shut_home_is_quiet` measures the whole range. Steps, latches and water stay loud enough for a phone.

### 38. Blocks on a sharp screen
- **Symptom:** jagged edges on a Retina Mac or an iPhone, and a clean picture in every check.
- **Cause:** the canvas had one pixel for each that the page counts, and the browser stretched it. The checks run at that scale.
- **Check:** look at the tour with `deviceScaleFactor` 2 and 3. Atum World's `ladder.gd` sets how many pixels the rooms get, and
  gives some back when the picture runs slowly.

### 23. A maker's mark
- **Symptom:** a real trademark on an appliance.
- **Cause:** it was copied from the photo.
- **Check:** P5. The kit has no way to draw one. Leave `badge` at `null`.

### 25. It only builds here
- **Symptom:** a fresh machine cannot compile.
- **Cause:** files were read from another checkout beside this one.
- **Check:** B6. Assets are pinned by digest in `foundation/assets/manifest.json`.

### 26. Failures from a busy computer
- **Symptom:** the renderer times out, or a page is not ready in time.
- **Cause:** a small computer was swapping, because two heavy steps ran at once.
- **Check:** `foundation/acceptance/run.py` runs one step at a time. Close other programs and run the step again. Never
  loosen a gate to make it pass.
