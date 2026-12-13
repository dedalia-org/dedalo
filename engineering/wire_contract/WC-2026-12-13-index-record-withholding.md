# WC-2026-12-13-index-record-withholding — a relation_index pointer to an unreadable RECORD is label + id, everywhere

- **Date:** 2026-12-13 (RC deep audit delta — lane C1: RCY-033; owner ruling 2026-12-13 "same
  rule everywhere").
- Amends: WC-2026-11-11-relation-index-related-list-context (the existence-only rule was per
  pointing SECTION; it is now per pointing RECORD as well), WC-2026-12-13-inverse-scope-page (the
  one boundary, `currentRecordWithholding`, now has its second consumer).
- Code: `src/core/relations/models/relation_index.ts` (`withheldPageRecords`, `admittedHits`,
  `indexRecordWithholding`, `markedExistenceEntries`; own-config paths pass `withheldRecords`),
  `src/core/relations/config_children.ts` (`pointerIsExistenceOnly(tipo, sectionTipo, sectionId?)`
  + `pointingRecordWithheld`), its three readers passing the pointer's id:
  `src/core/resolve/relation_list.ts` (flat cell / panel), `src/diffusion/resolve/resolver.ts` (the
  export crossing), `src/diffusion/export/atoms.ts` (the export fan-out).

CLASS: an inverse reader of pointing records whose existence-only rule asks the pointing SECTION
only — a record in a readable section but outside the viewer's projects / record ACL had its
columns read and emitted (edit form, get_data, panel, export). Sites: every relation_index reader
— the edit/get_data emission (config-less entries and own-config portal expansion), the flat cell
reader (panels, Referencias), the export crossing and fan-out. The rule is ONE predicate
(`pointerIsExistenceOnly`, section then record) over ONE boundary (`currentRecordWithholding`:
scopeRecords — section grant + projects + record ACL; undefined for a global admin and an
internal read).

## Shape before → after

| Pointer (viewer may read the section) | Before | After |
|---|---|---|
| record in scope | entry + columns | unchanged |
| record OUT of scope — edit / get_data | entry + columns | entry, `existence_only: true`, no column cells |
| record OUT of scope — panel / flat cell | its columns | section name + id |
| record OUT of scope — export (value / grid_value) | its columns | section name + id (no refusal) |

The SET of pointers is unchanged (every pointer, the total — WC-2026-11-11, RCX-274 owner rule:
"nobody points at it" stays a safe delete check). The pool a config-less entry list is drawn from
excludes withheld records from content reads only. Global admins and internal reads unchanged.

## Gates

- `relation_index_context_native` RCY-033 legs (config-less get_data + section edit: the
  out-of-project pointer kept, marked, cell-less; admin control).
- `scope_records_native` CONF_INDEX legs (configured index: get_data + section edit).
- `tool_export_value_relation_native` G6 D6 (rebased): A6#6 (readable section, other project) is
  `zz t09 frontier root 6` for the scoped persona — interactive cell, edit form (no A7 cell),
  export value + grid_value + cell bytes; admin unchanged.

Mutants red: record step off in `pointerIsExistenceOnly` (interactive + export legs, 10), the id not
passed at atoms.ts (export legs, 8) or resolver.ts (8); the relation_index withholding off
(relation_index_context / scope_records legs).
