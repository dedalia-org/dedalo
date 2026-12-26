# component_info widgets — the IPO widget framework

component_info is the formula/process component: an instance's ontology
`properties.widgets[]` declares widgets (`{widget_name, path, ipo}`) that
**import** data from other components, **process** it, and **output** result
items (IPO). Widget code is organized by discipline TLD, mirroring PHP
`core/widgets/<tld>/<name>/` and the byte-identical client
`client/dedalo/core/widgets/<tld>/<name>/js/`.

Dispatch is **by `widget_name` through `registry.ts`** — never by loading
code from the ontology-authored `path` (the TS answer to PHP's
include-by-path). The `path` on each descriptor is verification data: the
tripwire binds it to the client module that renders the widget.

Enforced invariants (test/unit/info_widget_registry_tripwire.test.ts — the
authoritative list; this README only points at it):
client-tree path binding · gate coverage per ported widget · a reason per
unported stub · single dispatch home · DB census over declared widget_names.

## Files

| File | Role |
|---|---|
| `widget_common.ts` | `InfoWidgetDescriptor` contract, `WidgetContext`, shared IPO helpers (`readWidgetComponentData`, `resolveCurrent`, `findTyped`, `phpRound`), the two loud errors |
| `grid.ts` | dd_grid_cell_object builders (`buildPortalGridValue`, `resolveGridColumns`) |
| `registry.ts` | `INFO_WIDGETS` map + `computeInfoWidgets` (read aggregate) + `computeInfoDataList` (edit datalist) + `getInfoWidget` (fail-loud lookup) |
| `calculation/fn_kit.ts` | the `CalculationFn` contract (`[]` = a registered fn's deliberate "no value") + the shared PHP-arithmetic primitives both registries use |
| `calculation/functions.ts` | the GENERIC process-fn table (`/calculation/formulas.ts`: `summarize`) — a TLD's fns live in `src/tld/<tld>/calculation.ts`, dispatched by `process.file` through `src/tld/registry.ts` `resolveCalculationFn` (SEC-052 twin: the file is a lookup KEY, never a path) |
| `<tld>/<name>.ts` | one widget = one module exporting one `InfoWidgetDescriptor` |

## Add a widget (the honest checklist)

1. Start from the reference pair: `widgets/test/test_info.ts` and its client
   module `client/dedalo/core/widgets/test/test_info/js/`. The keys the client
   render matches on (`widget_id`, `id`) are part of the contract: emit both.
2. Create `widgets/<tld>/<name>.ts` exporting `export const <name>:
   InfoWidgetDescriptor = { name, path, computeData, … }`. `name` must equal
   the ontology `widget_name` AND the client JS class/file name; `path` must
   equal the ontology `path` (the tripwire checks the client module exists).
   Optional facets: `isAsync` (PHP `is_async()`), `computeDataParsed` (PHP
   `get_data_parsed` — grid/export/diffusion), `computeDataList` (PHP
   `get_data_list` — edit datalist).
3. Register it in `registry.ts` (`INFO_WIDGETS` array).
4. Add a unit test whose `test()` title contains the widget's name (the
   tripwire looks for it in `test/unit/` and `test/parity/`). It builds its own
   situation on the generic `test` TLD, or a `zz…` scratch TLD, and asserts the
   emitted items: `test/unit/calculation_widget_native.test.ts` is the pattern.
5. Calculation process fns: a GENERIC one (ontology `file:
   "/calculation/formulas.ts"`) goes in `calculation/functions.ts`
   `CALCULATION_FUNCTIONS`; one an ontology files under a TLD (`file:
   "/<tld>/calculation/<module>.ts"`) goes in `src/tld/<tld>/calculation.ts`
   (own-TLD-only law, `engine_install_tld_tripwire`). Both are STATIC tables;
   the block must declare `engine: "ts"` and a `.ts` file — a PHP-era block
   is refused (ontology.invalid_node), never aliased. A TLD fn may not reuse
   a generic name. Never load ontology-named files.
6. Not implemented yet? Register an `unported` stub (`{name, path, unported:
   {reason}}`) with a reason of at least 20 characters: the tripwire refuses a
   shorter one. Compute then throws `WidgetUnportedError` (never silent []).

`bun test test/unit/info_widget_registry_tripwire.test.ts` tells you what is
missing at every step.
