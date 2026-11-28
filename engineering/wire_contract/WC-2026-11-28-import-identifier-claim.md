# WC-2026-11-28-import-identifier-claim — a mapped import claims its identifier under lock before it creates

- **Date:** 2026-11-28 (RC delta audit RCD-22, S2).
- **Decision:** DEC-12 (native gate in the same commit). No owner decision needed: the change
  restores the identity law the code lookup already states (one identifier names one record);
  no new refusal code, no new report field.

## Shape before (TS)

MARC21 (`resolveMappedCodes`) and Zotero (`resolveMappedCodesInWholeSection`) turned every
identifier into an address at PLAN time — a plain search, outside any record transaction, no
lock. "No holder" became `sectionId: null`, and `importMappedRecords` CREATED the record later,
with no lock on the identifier and no second look. Two runs of one export (the maintenance lane
runs two jobs at once) both planned "none" and both created: two records with one key, and every
later run carrying it was refused `resource.conflict` ("held by more than one record … Nothing
was imported") until a human merged them. A Zotero item ADDRESSED by its call-number had the same
gap: its key, created on another record since the plan, was written onto a second record.

## Shape after (TS)

The plan attaches each coded record's claim (`MappedRecord.codeClaim`: code component, every
spelling — the identifier and its `altCodes` — and the plan's own lookup). A record planned as a
CREATE or an ADDRESS, FIRST in its transaction (before the iri label and link-name locks — one
global order: identifiers, labels, links, records), takes `acquireValueClaimLock(section, code
component, spelling)` for each spelling, sorted, and asks the lookup again under it:

- no holder → created, as before;
- a holder, no address → written INTO the holder: the run reports it **updated**, not created
  (what a sequential run reports). A whole-section (Zotero) holder is an `unscopedMatch`, so the
  record door is asked first (an out-of-scope holder refuses the item `perm.out_of_scope`, as a
  plan-time match does), and the Zotero key guard (`matchedKeyGuard`) applies to it too;
- an address whose identifier another record now holds → the item is refused
  `resource.conflict` (`RecordResult.refusal`, the Zotero report's `refused[]`), the address not
  created — the plan-time rule 5 judged at write time.

A record the plan matched is unchanged (its row lock and `matchGuard` already serialise it).
Report shapes are unchanged; only which bucket a racing record lands in.

## Gate reconciliation

- `test/unit/import_code_claim_native.test.ts` (new) — the executor + both lookups on the suite
  DB (test3 / test162): a stale plan updates the first run's record, scoped and whole-section;
  two concurrent runs leave one record; a run provably WAITS on another claimant
  (`pg_blocking_pids`) then updates its holder; the other spelling is claimed too; an addressed
  item whose key another record took is refused, its address not created; the self-held control.
- `test/unit/tool_import_zotero_native.test.ts` — the door: one export submitted twice at once
  (one holder, the next run not refused); a holder born outside the importer's projects under the
  claim (refused `perm.out_of_scope`, no second record); a legacy record appearing after the plan
  and bound by another library meanwhile (refused `resource.conflict`, never re-keyed).
