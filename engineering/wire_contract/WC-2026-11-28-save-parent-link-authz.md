# WC-2026-11-28-save-parent-link-authz — the save of component_relation_parent judges the parent it adds

- **Date:** 2026-11-28 (RC delta audit, RCD-21 sibling, S2).
- **Decision:** DEC-12 (gated: `test/unit/save_parent_link_authz_native.test.ts` on the
  `zzspl` situation — one real thesaurus section, two virtuals, a section with no children
  component and one in another matrix table, all listed by the parent component's
  request_config; two personas).
- **Shape before (TS):** `WC-2026-11-28-update-parent-authz` made `dd_ts_api`
  `update_parent_data` ask, of the node a term is hung under, level 2 on its section and a
  node whose tree renders the term. The same link written from the term's EDIT FORM — the
  `save` of its `component_relation_parent` through `saveComponentData` (also the MCP write
  tools, the change-plan, the children write-through) — asked neither: dispatch grants the
  CHILD's component only, and the insert door's target gate admits every section the
  component's request_config lists. A reader of a listed foreign thesaurus could graft a term
  into it; a term could be hung under a listed section no tree shows it in (no children
  component, or another matrix table) and vanish from every tree.
- **Shape after (TS):** one rule, `src/core/relations/parent_link_rule.ts`, asked by the save
  door for `component_relation_parent` in the save transaction after the owner row lock and
  before the write, for every parent link the save ADDS over the stored key (insert, update,
  set_data, append — a KEPT link is never re-judged, so an unrelated save never deletes a
  stored link):
  - level 2 on the new parent's section — `403 perm.denied`, coordinates `{section_tipo:
    <new parent section>, required_level: 2}`. Judged as the threaded principal, else the
    request's, else the user the save is attributed to (the insert door's gate-2b identity of
    last resort) — never skipped;
  - a node whose tree renders the term: the new parent's section has a
    `component_relation_children` whose related parent IS the saved component, and both
    sections share a matrix table — `400 relation.insert_refused`, details `{constraint:
    'off_target', section_tipo: <new parent section>}`.
  One refusal rolls the save back: nothing written, no Time Machine row.
- **Unchanged, deliberately:** the cycle check (`tree.cycle`) already ran at the record-write
  chokepoint for every writer (ONT-5). EXISTENCE of the new parent keeps the T1-19 law at this
  door — a DELETED record is refused (`relation.target_deleted`), a never-existed address is
  accepted (ruling C27: imports need forward references) — while the tree doors keep their own
  locked existence step. The record scope of the child is dispatch's, as for every save.
- **Reason:** authorization belongs where the write lands, and one link must get one answer
  whichever door writes it.
- **Gate reconciliation:** no parity gate replays a parent-component save that adds a
  foreign or off-tree parent; no fixture change. Client unchanged: the portal UI already shows a
  refused save.
