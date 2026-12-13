# WC-2026-11-30-hierarchy-root-name-write-grant — ensure names a foreign root only under the actor's grant

- **Date:** 2026-11-30 (RC deep audit, RCX-111; the F2 rule applied to naming).
- **Decision:** DEC-12 (gated: `test/unit/hierarchy_root_name_grant_native.test.ts` — a
  non-admin with no grant on the declared section: linked, not named; root control: named with a
  TM row; mutants: the old unconditional fill, the grant skipped).
- **Shape before (TS):** after linking or keeping a root in the section hierarchy53/58 declares,
  `ensureRootTerm` filled its empty term with the hierarchy's name by a raw `updateMatrixKeyData`
  — whatever section the editor declared, no write grant, no project scope, no TM row, no
  modified stamp, no save event on that section.
- **Shape after (TS):** `nameEnsuredRoot`. The hierarchy's OWN provisioned section
  (`isOwnProvisionedSection`) keeps the raw system fill (`writeProvisionedRootName`, the
  sanctioned derived writer). Any other declared section is named only when the ACTING principal
  passes `authorizeRecordAccess` (write, level 2 on the term, section floor 1, record scope;
  door `tool_hierarchy.name_root`), through `saveComponentData`, one save per language: TM row,
  stamp, save event, observers. A refusal writes nothing and is reported in `applied`
  ("root left unnamed (the acting user may not write …)").
- **Response shape:** `applied` may carry the new "root left unnamed" line for a foreign root.
- **Gate reconciliation:** writer-closure / write-obligation / tree census rows renamed
  `#nameRootTerm` → `#writeProvisionedRootName`; dd128 census row for `hierarchy_state.ts`
  (`not-dd128`). No fixture change.

## Addendum 2026-12-13 (RCY-391 review) — all languages or none

The principal writer saves the name one language per save. Those saves join the ensure
transaction, so a save that answers `ok:false` no longer rolls back its own work, and a
refusal in a LATER language left the earlier languages, and their TM rows, committed.
Now the per-language saves run under a savepoint (or in their own transaction when no
ensure transaction is open). A refusal throws inside it, rolls back every language
already saved, and is mapped back to the same "root left unnamed (… refused by the
save door …)" outcome. Gate: `hierarchy_root_name_grant_native` P.
