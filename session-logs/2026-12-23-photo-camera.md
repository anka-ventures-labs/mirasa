# Where a photo was taken from

23 December 2026. Branch `feat/photo-camera`, on top of `feat/true-views`.

**Why.** The one-shot test on a second home lost most of its time on furniture that stood a little wrong. It was found by
comparing photos with renders from somewhere else, and by a throwaway script per photo. The next home should start with this.

**What.** `foundation/tools/camera.py` takes some eight marked points per photo and finds the eye, the direction and the angle
of view without a first guess. Marks name things in a build (`sofa.max`), so nobody copies coordinates. Lengths may stay open
and come back measured. Every figure has its doubt, and the tool names a mark that contradicts the others. The skill asks for
it on the draft, before the first bake. Guide: `foundation/tools/README.md`.

**Checked.** `tests/test_photo_camera.py`: an invented room, two standpoints with and without the room given, an unknown shelf
height, twelve noisy tries against the stated doubt, three wrong marks, four refusals, and a run from marks to the player's file.
By hand on one photo each of two homes:

- In the measured home the bed fits within 0.25% of the picture. The wardrobe's three marks miss by 1.3 to 1.8%, so it stands or
  measures a few centimetres wrong. Not corrected yet.
- In the second home a desk corner came out 0.746 m high where the build has 0.74. The tool reports that a cabinet is
  misplaced and that the eye is only known within 0.4 m, because all marks are far away.

**Not covered.** Fisheye pictures and ones cropped off centre. Nobody has yet reconstructed a new home with it.
