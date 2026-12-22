# WC-2026-12-20-projects-picker-record-allowlist — the projects picker honours the dd478 record allow-list

- **Date:** 2026-12-20 (code-quality program, P2-4 / Q5.9).
- **Decision:** WC-2026-08-12-filter-records-enforced (the dd478 list binds every door, a global admin's own list included — RCY-163).
- Code: `src/core/relations/filter_projects.ts` (`resolveProjectsScope`, `narrowByRecordAllowList`, `getUserAuthorizedProjects`, `emitAuthorizedProjects`, `admitPickerProjects`), `src/core/security/filter_records.ts` (`recordAllowList`), `src/core/security/scope_ledger.ts` (emitter `filter_projects.authorized_projects`, `admitForEmitter`), `src/core/security/record_scope_doors.ts` (`OPTION_EMITTER_POSTURE`).

## Shape before → after

| Request | Before | After |
|---|---|---|
| component_filter edit `datalist` (dd153 options) for a caller whose dd478 list names dd153 | every project of the caller's membership (a global admin: the whole catalog), each with label, id, order and `parent` | only the projects the list allows; `parent` (the nearest AUTHORIZED ancestor, AUTHZ-06) is computed over that narrowed set |
| component_filter list value of a stored project the list excludes | its label | nothing (as for a project outside the membership) |
| adding a project the list excludes (`project_not_member` rule, `added_relation_locators.ts` — the relation insert door, the Time Machine restores, record duplication) | accepted | refused `project_not_member` — the write reads the same scope as the picker; a restricted global admin included |
| a caller with no dd478 entry for dd153 | — | unchanged, byte for byte |

The cache key is the effective project set (membership ∩ dd478), so a list change lands on a fresh entry with no eviction.

The emitter check (test process / dev server) judges every emitted project against the picker's OWN admission, computed from the raw predicates (global admin or dd170 member, AND admitted by dd478) apart from the scope the list was built with, and held as this emitter's OWN admission (`admitForEmitter`; `OWN_JUDGE_EMITTERS`): the picker's predicate is not `scopeRecords`, so it pre-admits no dd153 id to any other emitter, and a dd153 record another door admitted in the same request never admits it here.

## Reason

Every scoped door refused a dd478-excluded dd153 record while the picker offered its label and id: the list was not a boundary on this door.

## Gates

`test/unit/filter_projects_scope_native.test.ts` (3) — a non-admin whose list excludes their project gets no option and no list-value label; a restricted global admin gets only the listed project; the DOOR handed a scope that lost its narrowing (`emitAuthorizedProjects` with `all` / the bare dd170 set / a non-member project) is refused `internal.invariant`, even when another door admitted the record in the same request; the honest door seeds nothing into the shared ledger, and an own admission admits nothing to another emitter; `parent` (scratch projects CHILD → MID → the ACL project) is MID unrestricted, the ACL project when the list excludes MID, null when no ancestor is allowed; the write rule (`refuseAddedRelationLocator` on test3's component_filter) refuses an excluded project for a member and for a restricted admin, admits a listed one, and admits again once the list is lifted. `test/unit/record_scope_doors_tripwire.test.ts` §6 — every record-option shape in src/ + tools/ (AST census: a display member beside an inline, named or sibling-key record address) is classified; a `checked` shape's emitter call lives in its file; the `open` set is shrink-only (the numisdata period widget's `HierarchyEntry`, a known unjudged thesaurus enumeration, is its one member).

**Fixture interaction (DEC-14b):** no frozen ORACLE fixture carries a dd478 list on dd153; no re-harvest.
