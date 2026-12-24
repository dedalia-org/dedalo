# WC-2026-12-23-diffusion-column-definitions — a column definition that cannot work is refused or reported, and a wide table fits its statement

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-468, 487, 503, 552, 570).
- **Code:** `src/diffusion/plan/{compile,types,virtual_tree}.ts`, `src/diffusion/targets/mariadb/{db,sql_generator}.ts`.

| Case | Before | After |
|---|---|---|
| two fields of one table with the same name | MariaDB errno 1060 blocked every table of the element; a file format wrote the last value twice | compile error naming the fields |
| a field named `section_id` or `lang` in a table | errno 1060, or the key overwritten | compile error |
| a table alias whose own field repeats an inherited name | both columns | the alias's own replaces the inherited one |
| a ddo whose `parent` chain never reaches the record | an empty column, silently | degradation `unreachable_ddo` in `validate` and in every run (it still publishes) |
| `field_point` | a `POINT` column, which refuses every value | `MEDIUMTEXT`. An existing `POINT` column is not altered: drop it and publish |
| a value a date column refuses (errno 1292) | `internal.unexpected` | `diffusion.value_rejected` |
| more than 65 535 bound values in one upsert | errno 1390, the run failed | fewer rows per statement (a protocol limit) |

Gates: `diffusion_plan_compile`, `diffusion_compile_degrade_native`, `diffusion_nested_table_columns`,
`diffusion_row_size_native`, `diffusion_value_rejected`, `diffusion_seed_compiles_native`.

Addendum 2026-12-24 (RDA-1349): `unreachable_ddo` covers an RDF property too. Its chain was compiled past the check, so
an RDF document lost the value in silence; columns and RDF properties now compile through one function
(`compile.ts` `compileNodeChain`). Gate: `diffusion_rdf_graph_native`.
