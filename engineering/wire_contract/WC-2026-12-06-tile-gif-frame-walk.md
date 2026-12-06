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
