# WC-2026-12-24-diffusion-composed-cells — a cell composed from several sources shows every source in every language

- **Date:** 2026-12-24 (RC deep audit, Phase C2: RDA-888, RDA-889, RDA-893, RDA-1242, RDA-1680).
- **Amended:** 2026-12-25 (final review: RDF-18, RDF-19): the law below, whole; the neutral view and the leaf record.
- **Amended:** 2026-12-25 (RDF-51): what `get_first` picks from several sources stays several; an empty neutral value holds no rung.
- **Amended:** 2026-12-25 (D-w8-1, owner ruling): rule 5, values share a row by the record they were read from.
- **Code:** `src/diffusion/parsers/record_rows.ts` (`recordRowsOf`, `sharedReadPath`, `sharedLeafRecord`), `parsers/lang_views.ts` (`langViewsOf`, `asOneSource`, `asPicks`, `asCellValues`), `parsers/parser_text.ts`
  (`textFormat`), `parsers/parser_misc.ts` (`mapCustom`, `iriFlat`), `parsers/parser_helper.ts` (`merge`, `getFirst`),
  `resolve/composed_rows.ts`, `resolve/transform.ts` (`runFieldTransform`, `completionSpecOf`, `collapsePerLang`,
  `oneValuePerLang`), `resolve/resolver.ts` (`withLeafRecord`, `readThrough`, `sectionLabelAtoms`).

## The law of language views and record identity

1. **Source.** One source is one ddo handle and component of one record. Below the first hop that record is the one
   the value was READ from (`ValueMeta.leafRecord`), not the first-hop record the cell's rows group by: the authors of
   one linked publication are several sources, and none fills another's gap.
2. **Ladder.** In each language, each source on its own gives its value in that language, else its language-neutral
   one, else the main language's, else the first language the field holds. A neutral value stored empty beside a
   translation is no value: the source falls to the next rung.
3. **Every language.** A cell is composed for each language a value holds AND for the language nobody holds: its
   neutral view, which the row projection gives to every other language. It is left out when the projection would
   reach the same values without it, and `merge` over the leaf columns leaves it out when its columns hold no text (a value of tags only).
4. **Result.** What a composing step emits is ONE source: all its languages carry the same identity.
5. **Rows.** `text_format` and `parser_map::custom` fill their template once per linked record, not once per position:
   - a value stands in the rows of the record it was READ from and of the records reached through that one, and in no
     other; a record without a value for a handle leaves its place empty;
   - the links of one relation (one ddo) on one record are the repeating set, in stored order, whatever section each
     points to; the same record linked twice is two rows;
   - values side by side with no record relation are paired by position, a single one repeated: several values of one
     component in one record, and handles read from two DIFFERENT relations of one record (surname from its people, role
     from its functions). Handles read from different sections are paired by record when one is reached through the other
     (the role of each person), and are rows of their own when both are links of one relation (a person and an entity);
   - the rule is the same at every depth, the records a field links directly included, with or without
     `group_by_section_id`; only atoms that name no link they were read through are paired by position alone;
   - one handle read in two places (two relations, or a record and one of its relations) is one list: the rows of
     the first, whole, then the rows of the second;
   - a value a step composed from several records belongs to the record they were all read through, and repeats there; a
     value `get_first` picked, and each value of `parser_info::widget`, keeps its own record.

   The resolver stamps the links followed to each value (`ValueMeta.readPath`: ddo, position, record). An atom with
   `leafRecord` alone is paired by it, the links into one section read as one relation.

It binds every step that composes: `merge` (both modes; `default_join`), `text_format`, `parser_map::custom`,
`parser_iri::flat`, the default completion, and the fan-out of a list. `get_first` and `get_tail` select by language
group, as before. The values `get_first` picks from one handle are one source (rule 4). Picked from several handles (without
a handle: several components), each of these keeps its own name and has one record for all its languages, so a later composing step shows
them all; a cell that ends with them shows one value per language, not a list. `merge_columns` composes finished columns, with the same ladder.

| Case | Before | After |
|---|---|---|
| `text_format` `${a} ${b}`, `a` neutral (`MNAC`), `b` translated (`Museo` / `Museum`) | with three or more sources, the translated rows without the neutral ones; with two, a stray `' , '` between them | `MNAC Museo`, `MNAC Museum`; an untranslated language: `MNAC` and the main language's name |
| `parser_map::custom`, a translated handle | ONE list whose text joined every translation (`Ánfora, Amphora`) | one list per language; one neutral list when no value carries a language |
| no parser, `output_format: "json"`, neutral and translated sources | the neutral ones missing from the translated rows | all of them in every row |
| standalone `merge` of neutral and translated values | the same | the same |
| a neutral name with a Greek version only, in Spanish and English: `text_format`, `parser_map::custom`, standalone `merge`, a JSON list | the neutral name (`parser_map::custom`: both joined) | the neutral name |
| the same through `merge` over the leaf columns (also the automatic one of a text column) | the Greek one | the neutral name |
| two people below the first hop, one with a name in the row's language (`text_format`) | the values out of step: `Papadopoulos, Giorgos | Ruiz, Ana, Γιώργος` | each beside their own: `Papadopoulos, Γιώργος | Ruiz, Ana` |
| three people below the first hop, the second without a name: `text_format` `${b}, ${a}` | the next name moves up: `Ruiz, Ana \| Gomez, Luis \| Gil` | `Ruiz, Ana \| Gomez \| Gil, Luis` |
| the same through `parser_map::custom` | `Ruiz, Ana, Gomez, Luis, Gil, ` | `Ruiz, Ana, Gomez, , Gil, Luis` |
| three people linked directly, the second without a title, no `group_by_section_id` | `Gil, Doctora \| Gómez, Maestra \| Ruiz` | `Gil, Doctora \| Gómez \| Ruiz, Maestra` |
| only one of two people has a name | repeated: `Ruiz, Ana \| Gomez, Ana` | `Ruiz, Ana \| Gomez` |
| `${t}: ${b}`, two linked publications, the first with two authors | titles by position: `T1: Ruiz \| T2: Gomez \| Gil` | `T1: Ruiz \| T1: Gomez \| T2: Gil` |
| the same through `merge` | the other person's name missing | both names |
| `parser_iri::flat` over several records, one link with a version | the other links missing from that language | all of them |
| a parser on each value of a JSON list, neutral and translated records | the neutral ones missing from the translated rows | all of them |
| section names of a reference (`map_locator_to_section_label`), one not translated | missing from the translated rows | its main-language name |
| `text_format`, then `merge` | the finished rows read as source columns: `["Ana Ruiz | Luis Gil, "]` | one entry per row: `["Ana Ruiz","Luis Gil"]`; `string` joins the rows, `nested` gives one list per row |
| `text_format` over several columns, several rows, no `merge` | joined by the last step's `records_separator` | unchanged |
| a step with an `id` that yields nothing (a root term without itself, an empty paragraph) | the UNPARSED value again: a locator's JSON, `<p></p>` | the handle is empty |
| `merge` / `get_first` results | each language stamped with the record it was first seen in | one record for all its languages (`get_first`: of each source) |
| `get_first`, then `text_format` `${a}: ${b}`, `a` neutral, `b` translated | the neutral one apart: `MNAC: , : Museo` | `MNAC: Museo`, `MNAC: Museum` |
| `get_first`, then standalone `merge` of the same two | the neutral one missing from the translated rows | both in every row |
| a neutral value stored empty beside a translation (`''`, `Museo`), a language without its own | empty after `text_format` with another field, `parser_text::map_value` or `get_first`; the main language's through `merge` over the leaf columns | the main language's |

**The output ceiling** (WC-2026-12-18-diffusion-map-custom-weight): `parser_map::custom` charges per language, as
`text_format` does. Grouped `text_format` charges the separators its text holds; it charged one more
`fields_separator` per linked record and no `records_separator`, so a value that fitted by less than one separator
was refused.

A published table keeps its old cells until its records are published again.

## Gates

`test/unit/diffusion_datum_replay.test.ts` ("composing several handles into one cell"; rule 5: "D-w8-1"),
`test/unit/diffusion_record_slot_native.test.ts` (RDF-19 and D-w8-1, through the resolver),
`test/unit/diffusion_map_custom_weight_native.test.ts` (RDA-1680, RDF-29). Each is red on the previous engine. No frozen
fixture changes.
