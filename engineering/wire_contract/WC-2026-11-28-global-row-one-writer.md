# WC-2026-11-28-global-row-one-writer — one global row, one writer per MariaDB database

- **Date:** 2026-11-28 (RCD-13, rc delta audit 2026-11-27).
- **Decision:** none new — the C11 failure policy of `WC-2026-11-12-global-table-maps`
  (an ontology defect refuses the element, never publishes partial) applied to writer identity.
- **Shape before (PHP):** v6 `save_global_table_data` keyed the row `<section_tipo>_<section_id>`
  and refreshed it delete-then-insert per record; two elements writing one database's global
  table for the same section were last-writer-wins, silently. The TS port kept that, and the
  alias-only `sourceCarriers` law made it worse: the real table's rows write NULL for a column
  only the alias carries, so publishing the real element emptied what the alias element filled.
- **Shape after (TS):** `compileElementPlan` / `validateElementPlan` REFUSE a table-format element
  when another element of the domain whose database name sanitizes to the same identifier
  publishes the same section through a DIFFERENT source table NODE (by tipo) whose
  `global_table_maps` (key-level alias fallback) reach the same global table NAME
  (`src/diffusion/plan/global_row_writers.ts`). One compile error per (section, global table):
  `global table '<g>' in database '<db>': section '<s>' has two writers — table '<t1>' (<tipo>)
  of this element and table '<t2>' (<tipo>) of element '<e>'; …`. Both elements of the pair are
  refused. Unchanged: different databases (each holds its own row), different sections (distinct
  keys — the numisdata701/numisdata845 shape), different global table names, the same table NODE reached by two elements (a
  `diffusion_element_alias` resolving to its real element's table: one writer identity). Scope: the domain tree (the carriers' scope).
- **Reason:** the global row key carries no writer; a row with two writers has no defined
  content, provenance (`ref_table`/`link`) flips, a withdraw through one element deletes the
  row the other publishes, and `public_tier` sees the row present — no drift is ever reported.
- **Gate reconciliation:** `test/unit/diffusion_global_row_one_writer_native.test.ts` (hermetic,
  R1–R3 refused, A1–A4 compile, P premise). No parity gate reads compile errors of global maps;
  no fixture change, no re-harvest.

## Addendum 2026-11-28 — writer identity is the carrier tipo, not the name (RCD-13 review)

The first cut exempted another writer whose source table had the same sanitized NAME. The
global row's content is decided per carrier TIPO (`deriveGlobalRows` compares `sourceCarriers`
with `section.tableTipo`) and by each node's own fields and maps, so an alias relabelled to
its real table's name, or two real tables sharing one name, still wrote one row with two
contents. Now only the same node (same tipo) passes; two nodes sharing a label are refused.
Gate: R4 (same name, identical maps), R5 (the audit shape with the alias relabelled), R6 (same
name, only one maps the alias-only column) refused; A4 now the same node via an element alias.
