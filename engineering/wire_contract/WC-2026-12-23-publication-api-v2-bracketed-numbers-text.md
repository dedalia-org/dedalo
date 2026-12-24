# WC-2026-12-23-publication-api-v2-bracketed-numbers-text — a published column's declared format decides whether its cells are JSON

- **Date:** 2026-12-23 (RC deep audit phase C2: RDA-439, lane S3; corrected the same day, lane M4, coordinator ruling: the declared output format decides, never the look of the value).
- **Code:** engine `src/diffusion/plan/column_formats.ts`, `plan/compile.ts` (`buildPublicationSchema`), `targets/mariadb/sql_generator.ts` (`mergePublicationSchema`); global rows `src/diffusion/project/global_table.ts` (`sourceFormats`, `withSourceFormats`); API v2 `publication/server_api/v2/src/db/column-formats.ts`, `src/utils/parse-json.ts`.

## Shape before

API v2 looked at each cell. First, `[1936]` and `[1936.50]` in a text column were served as the arrays `[1936]`, `[1936.5]`. Then every cell of bare numbers in brackets was served as text, on the claim that diffusion never writes such a list: it does (`parser_helper::merge` `pipe`, `parser_locator::get_section_id`, a global table's list of numbers), and those lists arrived as strings.

The same guess lost data where the engine wrote a **global table**: every source cell that parsed as JSON was decoded and written again. A text `[1936.50]` was stored as `[1936.5]`, `1.50` as `1.5`, `true` as `1`, `[]` as NULL, and `[12]` joined with `format: "string"` as `12`.

## Shape after

- **Engine:** the `publication_schema` row (id 1) carries `column_formats`: `{table: {column: "json" | "text" | null}}` (names in lower case; `null` = not declared, so a withdrawn declaration does not outlive the ontology's) for every section table and global table of the run, merged column by column over the stored row. `json` = the field's resolved `output_format` is `json` (explicit, or the default of a relation); any other explicit `output_format` is `text`. A field with none is `text` when it publishes text components as they are stored; otherwise (`component_iri`, `component_date`, `component_geolocation`, a parser with no `output_format`) nothing declares it (`null`). A global column follows what its `columns_map` writes; when two sections write different formats into it, it is not declared.
- **API v2** (records, search, resolved relations, batch, MCP):

| Column | `[12]` | `["1","2"]`, `{"a":1}` | `[12] \| [13]` |
| --- | --- | --- | --- |
| declared `json` | list | decoded | text |
| declared `text` | text | text | text |
| not declared | text | decoded | text |

- **Global tables:** each `columns_map` source is read by its column's declared format, compiled into the plan (`columnsMap[].sourceFormats`, so also in the `validate` payload): `text` byte for byte, alone, in a list or joined; `json` and `int` decoded as before; not declared, the last row of the table above.

## Compatibility

- **Global rows already published keep their old value.** Publishing the element again corrects them: the source tables were never damaged.
- A text source in a list of several is now always a string: `prisoner_number` of `global_search` (sources mdcat3644, mdcat3645, mdcat3646, all `output_format: "string"`) was `[null, 123, null]` and is `[null, "123", null]` when only the second has a number. The other shipped lists hold names (`title` and `pub_author` from mdcat1202): there only an entry that is all digits, or `true` / `false`, changes from a number or boolean to its text. Declare `int` or `json` on a source that must arrive as a number.
- A table published before this change, by v6 or by hand has no declaration and answers as in the last row, as it did the same day before. One publication of the element declares its columns; the rows' bytes do not change. The API sees it within 30 s.
- A `string` column whose text is JSON is now always a string. Until now a cell with one group (`["1"]`) was a list and one with several (`["1"] | ["2"]`) a string: the columns of `parser_locator::get_section_id_grouped` (such as `coins_data`). `JSON.parse` it, or declare `output_format: "json"` for the field. `resolve_relations` reads such cells as before.
- A column left out of the declarations keeps the value-shape rule for good, so an IRI, date or geolocation field with no `output_format` is still decoded. Set `output_format` on the field to fix its format.
- API v1 is unchanged: it serves every cell as a string and does not read the new key.

## Gates

- `test/unit/diffusion_publication_schema_native.test.ts`: the declarations, their merge, and the round trip (engine writer → suite MariaDB → API v2 in its own process).
- `test/unit/diffusion_global_table_native.test.ts`: each format, copied, listed and joined; the compiled `sourceFormats`.
- Package: `tests/parse-json.test.ts`.

## Addendum 2026-12-24 — a global column is decided over every element that writes it (RDA-1771)

A global table is shared by the publication elements of one database, and the declaration was made over the sections of
the element that ran: two elements writing different formats into one column each declared their own, and the last run
won. The column is now decided over every element of the database that maps a section into the table
(`global_row_writers.ts` `globalCoWriters`): different formats declare nothing (`null`), and a column only another
element fills keeps that element's format instead of `text` (`null` while that element does not compile). Publish one of the elements again to correct a stored
declaration. Gate: `diffusion_publication_schema_native`.
