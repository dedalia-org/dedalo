# WC-2026-12-28-empty-ddo-map-reported — a column whose `ddo_map` is empty is reported (`empty_ddo_map`)

- **Date:** 2026-12-28.
- **Decision:** owner, TODO-118 (approved plan).
- Code: `src/diffusion/plan/compile.ts` (`reportEmptyDdoMap`), `src/diffusion/plan/types.ts`
  (`PlanDegradation.reason`).

## Shape before (PHP and TS)

A column with `process: {ddo_map: []}` published NULL for every record, and nothing said it. The
v6 → v7 migration left such maps where it could not translate a directive (numisdata1340 and
numisdata1341, `nomisma_rdf`).

## Shape after

The column still publishes NULL and the element still compiles. `validate` and the run report carry
a degradation, `empty_ddo_map`, naming the field.

Not reported: an absent `ddo_map` (read from the node's relations), `exclude_column`, and a column
that says what it publishes without a source: a `parser_global` step, `default_value`, `empty_value`.

## Gate reconciliation

No frozen fixture reads the degradations. Gate: `test/unit/diffusion_compile_degrade_native.test.ts`.
