# WC-2026-12-23-export-value-column-per-field — the Standard export gives every declared field its own column

- **Date:** 2026-12-23 (RC deep audit, second freeze — lane D: RDA-599).
- Code: `src/diffusion/export/grid.ts` (`declaredPathKey`, `recordLines`).
- Diverges from the frozen oracle (fixture `f67ce127`, `75221f1d`): PHP registered the value
  column by the FIRST path step only.

CLASS: a column identity narrower than what the column holds. Two fields drilled through one
relation (`Bibliography > Title`, `Bibliography > Authors`) shared a key, so the second one's cell
replaced the first one's under the first one's header; on a record where the second was empty the
first one's value showed, so one column mixed two fields. Nothing said so.

## Shape before → after (`data_format: 'value'`)

| Site | Before | After |
|---|---|---|
| `col` line `key` | `<section>_<component>` of the first step | every declared step, joined `.` (the `grid_value` spelling); a ONE-step path keeps `<section>_<component>` |
| columns for N distinct declared paths | one per top component | one per path, in `ar_ddo_to_export` order |
| `#parents` / `#references` sibling keys | `<first step>#parents` | `<column key>#parents` |
| `group`, `path`, `label`, `ar_labels`, `model`, `cell_type` | — | unchanged (`group` stays the first step's key) |

Unchanged: `grid_value` (already keyed by the whole path) and `dedalo_raw`, whose column is the top
component's stored slice — the same bytes whatever was drilled below it — so one column per top
component is right there. Two entries with the same path and different options (separators, the
parents flag) still share their column: the field is the same.

## Gates

`test/unit/tool_export_breakdown_native.test.ts` (three fields through one portal → three columns,
each under its own header), `tool_export_native`, `tool_export_parents_native`,
`tool_export_relation_dataframe_fanout_native` (keys). The parity gates state the divergence
(`tool_export_differential`, `tool_export_breakdown_differential`).
