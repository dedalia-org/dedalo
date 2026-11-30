# WC-2026-11-30-move-identification-written — move_locator's identification hook writes the provenance stamp

- **Date:** 2026-11-30 (RC deep audit RCX-148, workstream W9).
- **Shape before:** a `transform_data::set_move_identification_value` hook in a move_locator
  definition recorded one `link_portal` delta (`table: <section_tipo>`, `target: name|q`,
  detail `Moved-from reference locator (idempotent new_only_once)`) and wrote nothing — no
  reference record, no locator on any moved record, on an irreversible move.
- **Shape after** (`src/core/update/transform/move_identification.ts`, action `new_only_once`):
  - the reference record of `section_tipo` whose `component_tipo` holds `q` is found, or
    created once (createSectionRecord) with `value` saved through saveComponentData — a
    literal per INSTALLED language (an undeclared one is an error line, not written), the
    translations sharing the first save's item id; a relation as one block. Delta
    `insert` (`target: <section_tipo>/<id>`, detail `reference '<q>'`). One reference per
    (section, component, q) per run (cache), found again on a re-run.
  - the locator `{type, section_tipo, section_id, from_component_tipo}` is inserted into
    `from_component_tipo` of every moved record (saveComponentData `insert`, TM-audited),
    skipped where already present. Delta `link_portal` (`table: <destination>`,
    `target: <ref section>/<id>`, detail `<from_component_tipo> stamped on N of M moved record(s)`).
  - dry run: one `link_portal` delta (`table: <section_tipo>`, `target: <q>`, detail
    `reference to create|reference <id> → <from_component_tipo> of N moved record(s)`), nothing written.
  - a malformed hook (action ≠ `new_only_once`, a bad tipo, no `q`/`value`, an unknown
    component) is an error line on a dry run and `update.refused`
    (`coordinates.rule: move_identification_invalid`) on an execute; a failed write, or no
    acting principal, is `update.refused` (`move_identification_write` /
    `move_identification_no_principal`) — the file's transaction rolls the move back.
- **Compatibility:** an operator's report of a move with the hook now shows the real deltas.
- **Gates:** `test/unit/transform_move_identification_native.test.ts` (zzmid situation:
  reference + stamps + TM, re-run finds, duplicate hook skips, dry run writes nothing,
  refusals); `transform_locators_native` (dispatch + validation on a dry run).
- **Fixtures:** none.
