# WC-2026-12-06-tile-gif-frame-walk — a relayed GIF is sized by its frame, and is one frame

- **Date:** 2026-12-06 (RC deep audit RCX-229; lane W11).
- **Why:** the tile proxy's decode-bomb guard read only the GIF logical screen descriptor;
  each image descriptor states its own size (to 65535) and Chromium enlarges the canvas to a
  larger first frame — a 256×256 screen with a 60000×60000 frame passed the guard. Frames were
  not counted either.
- **Shape after** (`src/core/geo/tile_proxy/image_bytes.ts gifSize`): the blocks are walked
  (global/local colour tables by their packed fields, extensions and image data by their
  sub-block lengths). The declared size = the screen grown to cover the frame's rectangle
  (`left + width`, `top + height`), then `RELAYED_IMAGE_LIMITS` as before. A GIF with no frame,
  MORE than one frame (an animation is not a map tile), or a block the walk cannot read declares
  no size → `not_the_image_it_claims` (never relayed, never kept). A frame cut short after it
  began still counts (browsers decode it partially).
- **Compatibility:** a still GIF tile is unchanged. Animated GIF tiles are no longer relayed.
- **Gates:** `test/unit/map_tile_proxy_native.test.ts` (frame past the screen, frame offset past
  the ceiling → image_too_large; animated, no frame, unknown block → refused; still GIF with an
  inner frame → 200; the four-types sample now a real one-frame GIF — `test/helpers/image_headers.ts
  gifHeader` emits frames + trailer). Mutants red: screen-only size, animation allowed, frame
  offset ignored.

## Addendum 2026-12-11 — the one-frame law holds for every type (RCY-254)

- **Shape after** (`image_bytes.ts pngAnimated`, `webpExtendedSize`): an APNG (a PNG carrying
  `acTL` before its first `IDAT`) and an animated WebP (VP8X with the animation flag `0x02`, or
  any `ANMF` chunk) declare no size → `not_the_image_it_claims`, as the animated GIF. Before,
  both were sized by their first frame and relayed: thousands of frames each cost a full decode
  per viewer.
- **Compatibility:** a still PNG (ancillary chunks included) and a still WebP (VP8X with
  `ALPH`) are unchanged. Animated PNG / WebP tiles are no longer relayed (200 → the proxy's
  refusal status, as for the GIF).
- **Gates:** `test/unit/map_tile_proxy_native.test.ts` (APNG, VP8X animation flag, ANMF without
  the flag, … refused; still controls → 200). Red on the prior HEAD; mutant red: ANMF ignored.
