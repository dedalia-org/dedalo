# WC-2026-12-24-diffusion-composed-cells — a cell composed from several sources shows every source in every language

- **Date:** 2026-12-24 (RC deep audit, Phase C2: RDA-888, RDA-889, RDA-893, RDA-1242, RDA-1680).
- **Code:** `src/diffusion/parsers/lang_views.ts` (`langViewsOf`), `parsers/parser_text.ts` (`textFormat`),
  `parsers/parser_misc.ts` (`mapCustom`), `parsers/parser_helper.ts` (`merge`, `getFirst`),
  `resolve/composed_rows.ts`, `resolve/transform.ts` (`runFieldTransform`, `completionSpecOf`, `shownPerLang`).

In each language, one source (a ddo handle of one linked record) gives its value in that language, else its
language-neutral one, else the main language's, else any: the ladder `merge`'s column slots already used.

| Case | Before | After |
|---|---|---|
| `text_format` `${a} ${b}`, `a` neutral (`MNAC`), `b` translated (`Museo` / `Museum`) | with three or more sources, the translated rows without the neutral ones; with two, a stray `' , '` between them | `MNAC Museo`, `MNAC Museum`; an untranslated language: `MNAC` and the main language's name |
| `parser_map::custom`, a translated handle | ONE list whose text joined every translation (`Ánfora, Amphora`) | one list per language; one neutral list when no value carries a language |
| no parser, `output_format: "json"`, neutral and translated sources | the neutral ones missing from the translated rows | all of them in every row |
| standalone `merge` of neutral and translated values | the same | the same |
| `text_format`, then `merge` | the finished rows read as source columns: `["Ana Ruiz | Luis Gil, "]` | one entry per row: `["Ana Ruiz","Luis Gil"]`; `string` joins the rows, `nested` gives one list per row |
| `text_format` over several columns, several rows, no `merge` | joined by the last step's `records_separator` | unchanged |
| a step with an `id` that yields nothing (a root term without itself, an empty paragraph) | the UNPARSED value again: a locator's JSON, `<p></p>` | the handle is empty |
| `merge` / `get_first` results | each language stamped with the record it was first seen in | one record for all its languages |

**The output ceiling** (WC-2026-12-18-diffusion-map-custom-weight): `parser_map::custom` charges per language, as
`text_format` does. Grouped `text_format` charges the separators its text holds; it charged one more
`fields_separator` per linked record and no `records_separator`, so a value that fitted by less than one separator
was refused.

A published table keeps its old cells until its records are published again.

## Gates

`test/unit/diffusion_datum_replay.test.ts` ("composing several handles into one cell"),
`test/unit/diffusion_map_custom_weight_native.test.ts` (RDA-1680). Each is red on the previous engine. No frozen
fixture changes.
