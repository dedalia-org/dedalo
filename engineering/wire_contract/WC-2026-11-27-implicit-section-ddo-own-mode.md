# WC-2026-11-27-implicit-section-ddo-own-mode — an implicit ddo of a SECTION owner carries the section's own mode; a component owner's carries list

- **Date:** 2026-11-27 (owner ruling RC-1 stamp — rulings sheet 2026-11-27, all
  recommendations accepted; the walk-source half of RC-1 landed earlier, aff5a722ad).
- **Decision:** owner ruling; DEC-12 gate: `test/unit/request_config_implicit.test.ts` →
  "RC-1 stamp — a section owner's implicit ddos carry its own mode; a component's carry list".
- **Shape before (TS):** every implicit list-family ddo was stamped `mode: 'list'`
  (`request_config/implicit.ts buildImplicitComponentListConfig`), section owners included.
  The explicit builder already stamped the section's own mode on mode-less ddos
  (`explicit.ts` step 7), so the two builders disagreed for the same owner.
- **Shape before (PHP/v6):** `$current_mode = ($model!=='section') ? 'list' : $mode`
  (v6 `class.common.php:3876`; frozen v7 `trait.request_config_v5.php:117`).
- **Shape after (TS):** ONE function, `explicit.ts ownerDefaultDdoMode`, serves both builders.
  A section in `search` → `search`, `list_thesaurus` (no `section_list_thesaurus`, falling to the
  `section_list` walk) → `list_thesaurus`, `list` → `list`, `edit` → `edit` (the edit form tree,
  unchanged). A component owner → `list` in every mode; `component_filter`'s projects column
  stays `list`.
- **Interaction:** `tm` never reaches the builder for a section (every section door aliases
  tm→list first: `section/read.ts`, `read_tm`, `time_machine_list`) —
  WC-2026-08-14-tm-ddo-mode-retired stands. `from_rqo.ts fillLabelAndMode` (client rqo
  consolidation) is a separate rule and is untouched.
- **Consequence:** a `search` / `list_thesaurus` implicit section ddo is not `list`, so per-cell
  emission policies gated on `ddoMode === 'list'` do not apply to it — exactly as for explicit
  section ddos already.
- **Reason:** parity with v6 and one predicate for both builders.
- **Gate reconciliation:** TS-native. The frozen PHP stamped the own mode too, so
  `request_config_differential` can only move toward green; measured unchanged (no banked red
  turned green, `parity_baseline.json` untouched). No re-harvest, no fixture edit.
