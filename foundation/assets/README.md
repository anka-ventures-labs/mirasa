# Assets and dependencies

`manifest.json` pins the file, SHA-256, download and origin of each input. `fetch.py` checks them on every use. No
photo of a listing is ever bundled.

## Bundled CC0 inputs

All from [Poly Haven](https://polyhaven.com/license), kept as WebP derivatives.

| Source | Credit | Role |
| --- | --- | --- |
| [Oak Wood Planks](https://polyhaven.com/a/oak_wood_planks) | Dimitrios Savva | Floor |
| [Natural Walnut Veneer](https://polyhaven.com/a/natural_walnut_veneer) | Jenelle van Heerden | Joinery |
| [Cotton Jersey](https://polyhaven.com/a/cotton_jersey) | colormass and Rico Cilliers | Soft furnishings |
| [Grass Path 3](https://polyhaven.com/a/grass_path_3) | Rob Tuytel | Ground |
| [Illovo Beach Balcony](https://polyhaven.com/a/illovo_beach_balcony) | Poly Haven | TV picture only |
| [Kloofendal Overcast](https://polyhaven.com/a/kloofendal_overcast_puresky) | Greg Zaal | Morning, dimmed at night |
| [Kloofendal 48d Partly Cloudy](https://polyhaven.com/a/kloofendal_48d_partly_cloudy_puresky) | Poly Haven | Midday |
| [Belfast Sunset](https://polyhaven.com/a/belfast_sunset_puresky) | Dimitrios Savva, Greg Zaal and Jarod Guest | Golden hour |

## First-party

- `foundation/godot/stride.gd`: the studio's own locomotion module, a byte copy pinned by `stride.lock.json`. No
  external licence is assumed for it.
- All geometry, material recipes, sounds, lights and cameras. No third-party room, furniture or city model.

## Dependencies

| | Licence | Used for |
| --- | --- | --- |
| [Godot 4.7.2](https://godotengine.org/license/) | MIT | Player and export. Its engine files are in every Web export |
| [NumPy 2.5.5](https://github.com/numpy/numpy) | BSD-3-Clause | Build only |
| [Pillow 13.0.0](https://github.com/python-pillow/Pillow) | MIT-CMU | Build only |
| [embreex 4.4.0.post1](https://github.com/trimesh/embreex) | MIT, Embree is Apache-2.0 | Light bake only |
| [Playwright 1.66.0](https://github.com/microsoft/playwright) | Apache-2.0 | Tests only |
| [ffmpeg](https://ffmpeg.org/legal.html), [brotli](https://github.com/google/brotli) | LGPL/GPL, MIT | External commands. Not redistributed |
| [GDGS 3.3.0](https://github.com/ReconWorldLab/godot-gaussian-splatting) | MIT | Optional photo scan in the native player. Never exported |
