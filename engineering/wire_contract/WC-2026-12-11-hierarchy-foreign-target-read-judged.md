# WC-2026-12-11-hierarchy-foreign-target-read-judged — inspect/ensure judge the caller's read on a declared foreign section; maintenance writes carry the pressing user

- **Date:** 2026-12-11 (RC delta re-audit `audits/2026-11-29_rc_deep/delta_reaudit/` RCY-222, RCY-070,
  RCY-071; RCX-111 class extended from the write to the probe, RCX-162 actor class).
- **Decision:** delta REMEDIATION C8 group D. DEC-12 gates:
  `test/unit/hierarchy_root_name_grant_native.test.ts` (N: no read grant → not inspected, nothing
  linked/named; L1: read only → linked, left unnamed; L2: write → named, TM author = the user; I:
  inspect as non-admin; C: reconcile apply from the widget as non-admin) and
  `test/unit/maintenance_write_actor_native.test.ts` (widget handlers + reconcile definitions write
  as the pressing principal; apply without an actor = `internal.invariant`; census of literal
  `-1` / `SUPERUSER_ID` actors).
- **Shape before (TS):** `inspectHierarchy` / `ensureRootTerm` probed the section hierarchy53/58
  declares — record existence, parentless records, the root record — with SYSTEM reads whatever
  the asker, so a non-admin learned (and linked) ids of a section they cannot read; tool_hierarchy
  `inspect` echoed them. `reconcile_status` apply, `export_hierarchy` *sync active status* and
  `database_info` *rebuild user stats* wrote as user `-1` (the superuser) whoever pressed.
- **Shape after (TS):**
  - a declared section that is NOT the hierarchy's own provisioned one is probed in the asker's
    record scope (`rootProbeFor`: global admin / system → unscoped; section read < 1 →
    `'<tipo> is not this hierarchy’s own section and you may not read it — not inspected'`, an
    `errors` line in ensure, the detail of the check in inspect; no id is echoed, nothing is linked,
    dropped or named). A stored root locator the asker cannot see is reported
    `'<address> (not a record you can see)'` and left as it is, never dropped;
  - `ReconcileRunOptions.actorUserId` (the widget passes the principal, the CLI names the OS owner
    `SUPERUSER_ID`); the hierarchy / ontology reconcile apply refuses `internal.invariant` without it
    and writes as it; the two widget handlers refuse `internal.invariant` without a principal and
    save as `principal.userId` (TM `user_id`, the `dd1521` user-activity record's creator).
- **Response shape:** `tool_hierarchy` `inspect` details and ensure `errors` may carry the two new
  lines above. No key added or removed.
- **Gate reconciliation:** none of the parity gates covers these doors. No fixture change.

## Addendum 2026-12-11 — review-diff round 1 (DE4, DE13)

- **The root link rule is decided in the SYSTEM view (DE4).** A scoped asker's partial view used to
  decide `empty` / `one` / `ambiguous`: a visible orphan beside a hidden root was linked as the
  root of the shared registry row, and a hidden root alone read as `empty` and was minted a second
  time. Now the rule runs over the whole section (`pickRootRecord`, no view); a scoped asker acts
  only on `empty` (a mint under their create rule) or on a single root they can see. Anything else
  answers ONE line, identical for every hidden case (no oracle):
  `'<component>: the root of <tipo> is not set — an administrator must link it'` in ensure
  `errors`; the same sentence ends the inspect detail. Nothing is linked, dropped or minted.
- **The typology refusal of generate / ensure (RCY-376, DE13).** `generate_virtual_section` /
  ensure refuse a hierarchy9 typology that does not exist
  (`'typology hierarchy13/<id> does not exist (choose a typology of the list)'`) or one beyond the
  explicit-id headroom of a typology grouper
  (`'typology hierarchy13/<id> is far above the typology groupers (<grouper>0 stands at <n>) —
  choose a typology of the list'`). The sentence is built from those facts; a caught error's
  text never reaches the wire. Before: such a typology provisioned (and raised the grouper counter
  irreversibly). Reaches the tool response through `provisioning failed: …`.
- **Gates:** `hierarchy_root_name_grant_native` H (hidden root + visible orphan; hidden root
  alone — one answer, nothing written), U (unseen stored root left as is), D (inspect through the
  real tool door), T (terms target); `hierarchy_typology_id_native` A–C. No fixture change.
