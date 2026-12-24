# WC-2026-11-30-source-table-one-owner — one owner section per published source table

- **Date:** 2026-11-30 (RC deep audit RCX-056 + RCX-066, workstream W7).
- **Shape before:** two sections could publish to one MariaDB `(database, table)` (two table
  nodes whose names sanitize to one, an alias renamed to its real table's name, or one table
  node relating two sections). The table is keyed `(section_id, lang)` with no section
  column, so the publishes overwrote each other's records. The record-delete door deleted
  the other section's row by id. The media-index rebuild diff-synced the one
  `dbs/<db>/<table>/` dir once per section, swapping markers between sections. The
  `public_tier` reconcile judged every id of the table against each section and deleted the
  other's rows as ghosts. The target map emitted EVERY section a table node relates to, while
  the runner publishes only the first.
- **Shape after:**
  - **Compile:** the element is refused. The plan error names the table, the database, both
    sections, their table nodes and elements (`plan/source_table_owners.ts`), within the
    element and across the domain's other table-format elements with a database of the same
    name. One section reaching one table through two elements still compiles.
  - **Target map** (`diffusion_graph.ts`): a node contributes its FIRST related section only,
    and a `(database, table)` that several sections still claim is marked `shared_with`.
  - **Record delete:** a marked target is terminal debt with a named reason. Nothing is
    deleted from it.
  - **`rebuild_media_index`:** a shared dir is neither synced nor swept. The report is
    `ok:false` with one `errors[]` line `<db>/<table>: one table claimed by sections A, B — …`.
  - **`public_tier` reconcile:** `detail` gains `shared_tables: string[]`, holding
    `"<db>|<table>: claimed by A, B"`. Such a source table is not compared and not applied;
    its global tables still are.
- **Compatibility:** an ontology that publishes one table from two sections no longer
  compiles. Rename one table, or move the section to another database. The new detail key
  is additive, and the maintenance widget renders unknown keys generically.
- **Gates:** `test/unit/diffusion_source_table_owner_native.test.ts` (compile R1/R2/A1–A3,
  `markSharedSourceTables`, delete door terminal, rebuild leaves a shared dir untouched) and
  `test/unit/diffusion_graph_native.test.ts` (first related section only; both claimants
  marked). NOT gated: the `public_tier` skip itself, which reads the live target map; the
  rule it reads is gated.
- **Fixtures:** none.

## Addendum 2026-12-24 — only the node a run writes claims a table (RDA-1765)

The compile publishes a section through ONE node per element (the first real table, else the first
alias) and its owner check claims by that node. The runtime map claimed by EVERY real table node, so a
second one the compile never writes marked another section's table `shared_with`: that section's
deletes went terminal and its public rows stayed. Now ownership is computed from the written node
alone, and an unwritten node on a table another section owns is no target at all (a delete by
section_id there would remove the owner's record). An unwritten node on a table nobody writes stays a
withdrawal target. Gate: `diffusion_source_table_owner_native` runs the same domains through
`validateElementPlan` and `walkDiffusionTargets` and requires the same verdict.
