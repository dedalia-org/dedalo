# WC-2026-11-28-save-order-section-binding — save_order requires write on every child section it reorders

- **Date:** 2026-11-28 (RC delta audit RCD-20, S2).
- **Decision:** DEC-12 (gated: `test/unit/ts_save_order_section_binding_native.test.ts`
  on the `zzsord` situation — one real thesaurus section, two virtuals of it sharing one
  order component, and a separate section with its own order component).
- **Shape before (TS):** `dd_ts_api` `save_order` required level 2 on the client-named
  `source.section_tipo` only. `sortChildren` then rewrote the order component on each
  `ar_locators[*].section_tipo` record (wherever the parent's children live), with the
  order tipo read off the NAMED section. All `hierarchy20` virtuals share one order
  component, so a principal with write on `es1` and read on `fr1` could renumber `fr1`
  (TM-stamped as theirs; on an ontology `<tld>0` parent also `dd_ontology.order_number`)
  by naming `es1` and sending `fr1`'s parent and complete child list. A named section
  whose order tipo differed from the children's wrote under the wrong key (or nothing).
- **Shape after (TS):** before the tree transaction, level 2 is required on EVERY
  distinct `ar_locators[*].section_tipo` (plus the existing check on
  `source.section_tipo`). One unwritable child section → `403 perm.denied`
  (coordinates `{section_tipo: <that child section>, required_level: 2}`), nothing
  written, never half-applied. Each child's order is written on ITS section's own order
  component (`section_map.thesaurus.order` of `locator.section_tipo`); a child whose
  section declares none is skipped (position burnt, like an unresolvable table). The
  section-map refusal (`409 resource.conflict`, verbatim) still answers when the NAMED
  section declares no order component.
- **Not gated, deliberately:** the parent's section. The parent record is not written
  (the order lives on the children); its coordinates only select which id_key-paired
  item of the children's order is rewritten, and `assertCompleteSiblingList` already
  binds the list to the parent's real children under its node lock. Requiring write on
  the parent would refuse a thesaurus editor reordering root terms whose parent is the
  `hierarchy1` registry record, a section they need not edit.
- **Reason:** authorization belongs where the write lands.
- **Gate reconciliation:** no parity gate replays `save_order`; no fixture change. The
  client (`ts_object.save_order`) is unchanged: it always sends children of one tree
  parent, and a refusal already restores the local order.
- **Addendum 2026-11-28 (RCD-20 review) — record scope on every child.** The section
  grant is not the whole write right: after the per-section level check, every
  `ar_locators[*]` record must also be inside the caller's projects (the record write
  target gate, `security/record_scope.ts`; one batched scope probe per section chunk). A
  non-positive id is refused for every caller first (`assertRecordWriteTarget` order).
  One out-of-scope child → `403 perm.out_of_scope` (coordinates `{section_tipo,
  section_id, operation: 'save_order'}`), before the transaction, nothing written. The
  parent stays ungated (not written; the complete-list rule makes every child of it
  in-scope already). Gate legs E (scoped writer, one child in a project it does not
  hold → refused, nothing moved, no TM row) and F (every child in scope → served) in
  `ts_save_order_section_binding_native`, on a `component_filter` the `zzsord` real
  section carries and its virtuals borrow.
