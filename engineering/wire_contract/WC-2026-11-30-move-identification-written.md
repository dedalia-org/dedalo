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
- **Addendum 2026-11-30 (W9 review2 S2-1/S2-5/S3-7/S3-16/S3-17 of 7503f78fbb^..ccb3ebb87b):**
  - the reference is FOUND by the hook's `value` in the MODEL's own value fields (a stored item
    carrying every field of one of the value's items, same text: `value` of a text, `iri` of a
    component_iri, `section_tipo`+`section_id` of a locator) — no longer by `e->>'value' = q`,
    which never matched an iri or a locator and minted a duplicate on every run. `q` stays the
    definition's label and the run cache key.
  - a literal item is built in the model's shape: an object item (`{"iri": …}`) passes through
    with its `id`/`lang`, a scalar is `{value}`. An item holding none of the model's value
    fields (or a relation value that is not a locator block) is a malformed hook (error line on
    a dry run, `update.refused` `move_identification_invalid` on an execute) — the shipped
    denomination_numisdata33_to_object1.json iri hooks now execute.
  - a value none of whose languages is installed: a non-translatable model (component_iri)
    writes the first one as its `lg-nolan` base (delta `insert`, detail `<lang> is not
    installed: written as the language-neutral base (lg-nolan)`); a translatable one is
    `update.refused` (`coordinates.rule: move_identification_no_language`) — never an empty
    reference. A skipped language beside a written one stays an error line.
  - a move that landed NO record creates no reference: one `link_portal` delta, detail
    `no record moved — no reference created, nothing stamped` (dry run and execute).
  - Gates: `transform_move_identification_native` (iri found across two runs, relation found
    across two runs, neutral base / refusal, malformed shape, nothing moved, and the hook run
    inside `withMaintenanceTransaction` — a failed stamp leaves OLD, NEW, REF and the TM as
    they were; the committing control lands).
- **Addendum 2026-11-30 (W9 review3 S2-2, #6, #7/#15):**
  - the literal's saves are PLANNED before the reference is minted (`planLiteralSaves`): the
    no-installed-language refusal (`move_identification_no_language`) now fires before
    `createSectionRecord` — no empty reference even with no transaction.
  - a NON-translatable literal (no `translatable`, no lang versions: every save stamped
    `lg-nolan`) stores ONE value — the first installed language's. It used to be refused
    (`ids` read under the request lang found none) or overwritten by an uninstalled language's
    neutral base. Each further installed language is an error line `'<q>' <lang> not written —
    not a translatable component: one value (<first lang>)`; ids are read under the lang the
    save stored.
  - Gates: `transform_move_identification_native` S2-2 legs (alone; beside an uninstalled lang;
    two installed langs), the S3-7 leg counts REF (none after the refusal), the S2-5 leg pins the
    stamp's refusal (`request.invalid_data` at the save door) and floors the reference's RAG
    index event inside the rolled-back unit.
- **Addendum 2026-11-30 (W9 review3 #19):** an existing reference is REUSED only when it holds
  the hook's WHOLE value — every needle matched (was: any one). A relation block matches on
  section_tipo, section_id, from_component_tipo (= the reference component) and type when the
  hook names one, with the SAME number of locators; a literal on every value the plan writes
  (its saves + neutral base, never a language it leaves out). A partial holder is never
  stamped: a new reference is created. The plan is made once, before the lookup — so the
  no-installed-language refusal now also fires on a dry run. Gate: transform_move_identification_native
  partial-overlap leg (relation block + literal; the whole value found again, no third mint).
