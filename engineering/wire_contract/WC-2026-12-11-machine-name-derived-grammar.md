# WC-2026-12-11-machine-name-derived-grammar — the name grammar judges the DERIVED machine name; an override's Term is in its rule scope

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-334, S3).
- **Decision:** delta REMEDIATION C8 group D. DEC-12 gate: `test/unit/machine_name_save_rules.test.ts`
  (*RCY-334* block: canonical lg-spa rung, override legacy rename at the projection, the override
  save rule, the label-node / stated-name controls; scope row `localontology0` + `ontology5`).
- **Shape before (TS):** `canonicalNameViolations` / `overrideNameViolations` ran the grammar
  (no surrounding whitespace, no control character) over the `ontology43` values only. On a
  flag-Yes node with an empty `ontology43` the parser derives the name from the lg-spa Term (an
  unconverted override's lg-spa first), so `'Título '` was projected as the published
  machine_name; an override's `ontology5` write was outside the rule scope altogether.
- **Shape after (TS):** the grammar also judges the name the kernel DERIVES
  (`derivedNameViolation`) — save (stage and strict), projection hold and export alike; an
  override's lg-spa Term on a flag-Yes node that states no `ontology43` is judged as the rename it
  is (`legacyRenameViolation`), and `ontology5` is an override trigger key. A save that
  introduces such a name is refused `ontology.machine_name_invalid` (HARD, as before for
  `ontology43`); a node already carrying one is held by the projection.
- **Response shape:** unchanged (the existing `invalid` refusal / held defect).
- **Gate reconciliation:** none. No fixture change.
