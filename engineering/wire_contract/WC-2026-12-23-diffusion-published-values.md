# WC-2026-12-23-diffusion-published-values — language names, period words, slices, links and reference tags publish what the record holds

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-433, 434, 465, 504, 569).
- **Code:** `src/diffusion/writers/{xml,rdf}.ts`, `src/diffusion/resolve/{period_words,ddo_fns,rdf_graph,resolver}.ts`,
  `src/diffusion/parsers/parser_date.ts`, `src/diffusion/resolve/rewriters.ts`, `src/core/resolve/lang_names.ts`,
  `src/core/labels/catalog.ts`.

| Case | Before | After |
|---|---|---|
| xml, per-language element | the first two letters of a code the short table lacked (`lg-arg` → `ar`, `lg-est` → a second `es`) | the ISO 639-1 code; without one, or for a variety that shares it (`lg-vlca` with `lg-cat`), the whole Dédalo code |
| words of a published period | a private table of ten languages, English for the rest | the language's own label catalog; then the words kept for `glg`, `nld`, `nob`, `swe`; then English |
| `data_slice` / `parents_slice` with a negative offset or length | selected nothing, or the wrong end | PHP `array_slice`, one implementation |
| an rdf link over a model that computes its locators (children) | no link | the linked records |
| merged rdf after an `xmlns` correction, with a held-back record's older file | the whole merge refused | the older part is left out and named; when every part is older they merge among themselves |
| the locator inside an inlined `<reference>` tag | every key the record stored | the locator law's keys and the three v6 ones (`section_top_id`, `section_top_tipo`, `from_component_top_tipo`) |

Repair on an install: republish. Gates: `diffusion_rdfxml_writers`, `diffusion_parsers`,
`diffusion_computed_inverse_native`, `diffusion_consolidated_withdrawn_native`, `diffusion_reference_inline`.

## Addendum 2026-12-24 — every language with an ISO 639-1 code has it (RDA-921)

The one code table (`src/core/resolve/lang_names.ts`) held 28 languages; it now holds every language with a
two-letter code (186 entries; Bokmål keeps `no`). The rules of the table above did not change, their answers did:

- xml, per-language element: `lg-est` → `et`, `lg-arg` → `an`, `lg-kor` → `ko` (before: the whole Dédalo code).
  Asturian (`lg-ast`) has no code and keeps `lg-ast`. A consumer of the XML that reads those elements by name must
  read the new name; republish to have one spelling in all the files.
- rdf: a literal in one of these languages is published with its `xml:lang` (before: the run was refused).
- the VTT `srclang`, the transcription language and the language asked of an external service use the same table.

Gates: `install_lang_catalog` (every installed language against the ISO table), `diffusion_rdfxml_writers`.

## Addendum 2026-12-24 (2) — rdf: a language with no two-letter code (RDA-921)

The `xml:lang` of a publication language that ISO 639-1 has no code for is its three-letter code (`lg-ast` →
`xml:lang="ast"`), a valid BCP 47 tag. Before, every record with a text in it was held back. Only a value that is no
language code (`lg-nolan`) is still refused. The xml format does not change: its element keeps the Dédalo code.

Gate: `diffusion_rdf_link_depth` ("tagged with its three letters"); mutant red.
