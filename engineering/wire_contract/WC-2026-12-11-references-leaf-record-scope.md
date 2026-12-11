# WC-2026-12-11-references-leaf-record-scope — a `references` search leaf asks the target record's scope, as the panel does

- **Date:** 2026-12-11 (RC delta re-audit Phase C, workstream C3; RCY-385).
- Code: `src/core/search/builders/builder_references.ts` (`authorizeTargetHosts`).
- Related: WC-2026-12-11-request-weight-budget (the per-target probe is charged,
  `search.references_hosts`).

## Shape before

The `references` leaf ("which records cite these targets") checked only read ≥ 1 on each
target's SECTION. The relation-list panel it mirrors (`section/read_facade.ts`
`assertRelatedHostReadable`) also checks the caller's RECORD scope on the host record. A
project-scoped editor could name a record of another project as a target. The panel refuses
that record, but the leaf answered which of the editor's records cite it.

## Shape after

After the section gate, each distinct numeric target record is judged with
`principalCanAccessRecord`. A record outside the caller's scope is refused with `perm.denied`
(coordinates name the target), before any SQL. A non-numeric `section_id` names no record of
ours, so the section gate alone applies. Each distinct target is one record-scope probe, and the
probes are charged to the request work budget before they run. An internal search (no principal)
is unchanged.

Gate reconciliation: no frozen fixture changes. The harvested `references` interactions ran as a
global admin, whose record scope is every record. No re-harvest is needed.

Gates: `test/unit/search_references_leaf_native.test.ts` ('RCY-385 editor: a target RECORD
outside her scope → perm.denied', with an in-scope control), `test/unit/request_budget_native.test.ts`
leg 6 (the charge site).
