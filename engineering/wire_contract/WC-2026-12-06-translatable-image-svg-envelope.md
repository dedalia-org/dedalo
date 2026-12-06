# WC-2026-12-06-translatable-image-svg-envelope — a translatable image's SVG envelope is its own language's

- **Date:** 2026-12-06 (RC deep audit, follow-up of the review fold 1d60f9897b; owner ruling
  2026-12-06 "translatable media is per language before the RC"; lane W11). Companion of
  WC-2026-12-06-translatable-media-lanes.
- **Why:** an image's SVG envelope (the vector-editor drawing over the raster) belongs to ONE
  raster. Every envelope WRITER already names it by the item's own language — the same identity
  as the raster it wraps, `<tipo>_<section>_<id>_<lang>.svg`: the layer save
  (`svg_overlay.ts` `persistSvgEnvelopesForKeys`), the regenerate (`createDefaultSvgFile` +
  `repointEnvelopeRaster`, called with the tool identity whose lang is the item's), the repair
  sweep (`repair.ts`, per item lang) and the duplicate (`cloneImageEnvelopes`, per item lang). The
  READ did not: `component_emit.ts` `resolveImageBaseSvgUrl` asked for `lang: null`, the
  lang-less `<…>.svg` no translatable image writes. So a translatable image's edit view got
  `base_svg_url: null` (no drawing shown), and a stray lang-less envelope (one drawn while the key
  was not translatable) was served over EVERY language's raster.
- **Shape before:** `base_svg_url` of a translatable image = the lang-less envelope's URL or null.
- **Shape after:** `base_svg_url` = the envelope of the item the client edits (entries[0], the
  view language's item since WC-2026-12-06-translatable-media-lanes `viewLanguageFirst`), named by
  that item's own `lang` (`component_emit.ts` `envelopeLang`); an untagged item's is the lang-less
  one (its files carry no language); a language whose envelope is absent answers null — never
  another language's nor the lang-less one in its place. A non-translatable image is unchanged
  (lang-less envelope). No key added or removed; the client is unchanged.
- **On disk: no migration.** The writers never wrote a lang-less envelope for a tagged item, and
  PHP's `get_svg_file_path` → `get_id` named a translatable image's envelope with its language
  too, so every existing envelope already sits where the read now looks. A lang-less envelope of a
  translatable image (key flipped to translatable after drawing) is deliberately NOT used as a
  fallback: it wraps the lang-less raster, not the language's.
- **Gate:** `test/unit/media_translatable_svg_envelope_native.test.ts` (scratch TLD `zzmisvg`:
  each language served its own envelope with a stray lang-less one present; a language without
  its own → null; untagged item → lang-less; non-translatable control). Mutants red: lang null,
  last item instead of the lead, view-language ordering removed.

## Addendum 2026-12-06 — review fold cb451a31e6 (S2 #1, S3 #2)

- **Cited:** the fragment `translatable-media-lanes` lists this entry in its `wc:` list
  (change_log_tripwire).
- **The translatable guard is gated:** the non-translatable control's item now carries
  `lang: 'lg-eng'` (a raw-stored shape, with a stray tagged envelope present) and is still served
  the lang-less envelope — the key's `translatable` flag decides, never the item's tag (mutant:
  guard removed → red). An `lg-nolan`-tagged item of a translatable image is served
  `<…>_lg-nolan.svg`, the name its writers give it (`item.lang ?? null`), never the lang-less one.
