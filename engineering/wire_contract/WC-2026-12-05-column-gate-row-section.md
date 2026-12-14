# WC-2026-12-05-column-gate-row-section — an unscoped section read judges each client column at the node's own section

- **Date:** 2026-12-05 (RC deep audit RCX-015, RCX-016, RCX-124; owner ruling D1; lane W1).
- **Why:** the unscoped column gate (`src/core/section/read.ts` `authorizedColumnMap`) judged
  a client show-map ddo at the section it DECLARED. A DIRECT column is emitted from each ROW's
  own record whatever it declares (`read_source.ts` emitRow), so declaring a rule-granted
  section (the tools register `dd1324`, the editing presets `dd655`, a public list) — or any
  section where the principal holds a grant keyed on that tipo — opened a component of the
  rows the principal may not read. A NESTED client ddo with no section (or `'self'`) was judged
  at the READ section, which stood in for its parent's foreign targets.
- **Shape before:** `ddoIsAuthorized(principal, declared ?? readSection, tipo)` only.
- **Shape after:** `unscopedColumnReadable`:
  - a DIRECT column (parent `self` / the caller) passes its declared section AND every row
    section (`sqo.section_tipo` plain strings, else the read section) whose records can hold
    the tipo (a row section that provably holds no such value — the tipo is owned by another
    real section — is skipped, the scoped path's `provablyNotOnScopedRecord` rule);
  - a NESTED ddo of a CLIENT map with no / `'self'` section passes only when every configured
    target of its parent component (the parent's own ontology config,
    `getElementTargetSectionTipos`) grants it; no parent in the map or no target = dropped.
    Stage 1 (`from_rqo.ts` `judgedSectionsOf` → `nestedTargets`) applies the same rule;
  - everything else: unchanged (declared section). Ontology maps keep decision (d).
  A failing column is DROPPED from the map (no value, no context), as every other column-gate
  drop — not refused.
- **Compatibility:** the vendored client builds show maps from server context, where a direct
  column declares its own section and a nested ddo its parent's target — unchanged output
  (`bun run test:client` green). Only a crafted map loses the columns it could not read.
- **Gates:** `test/unit/column_gate_row_section_native.test.ts` — a principal with the row
  section's grant but not the field's: the field declared at `dd1324` or at a section where a
  grant on that tipo is keyed is dropped; the full principal still reads it under both; a
  nested client child with an undeclared / `'self'` section is judged at the parent's target.
  Mutants: row check off → both direct legs red; stage-1 nested AND data-side nested off →
  the undeclared nested leg red (each layer alone holds it).

## Addendum 2026-12-06 — a mixed nested `['self', X]` is uncovered scope on the read side (review of 4325c76a47, S3 #2/#3)

`unscopedColumnReadable` no longer judges a mixed declaration's plain entries per entry
(`plainEntriesAdmit`, authz code no outcome could prove): a nested CLIENT ddo mixing `'self'`
with plain sections throws `engine.uncovered_scope` (`refuseMixedSelfDeclaration`). Unreachable
on the real path — stage 1 refuses every nested `'self'` spelling structurally first
(WC-2026-11-04-ddo-self-first-level-only) — so no client sees it. Gate:
`column_gate_row_section_native` stage-1-bypass describe (the control now asserts the stage-1
spy was called; the mixed leg throws only when stage 1 is bypassed). Mutant (throw removed) →
the mixed leg red.

## Addendum 2026-12-14 — the dd1324 shape is now closed by E1 for every caller

Since E1 (WC-2026-12-13-rule-grant-containment) a rule grant holds only its section's own elements. So
`(dd1324, RF)` for a foreign `RF` is level 0, and the declared judgement drops the column before the row
sections are asked. That holds for the FULL principal too: "the full principal still reads it under both"
no longer holds for `dd1324`. A crafted map declaring a section its column is not OF opens nothing, for
anyone. The vendored client declares a direct column's own section, so it is unaffected.

The row-section judgement is still proven by the leg where the field is declared at a section on which a
grant for that tipo is keyed (a PROFILE grant, which E1 does not touch).

Gate: `column_gate_row_section_native`.
- The FULL leg on `dd1324` now asserts no read.
- Mutants: row check off → the keyed-grant leg goes red (the `dd1324` leg is held by E1 first);
  E1 containment off → the FULL `dd1324` leg goes red.
