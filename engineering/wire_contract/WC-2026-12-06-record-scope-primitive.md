# WC-2026-12-06-record-scope-primitive — ONE record-scope predicate, judged at every read door

- **Date:** 2026-12-06 (RC deep audit — G1b, lane W2: RCX-034, RCX-108, RCX-161 and the
  class behind RCX-004/012/020/126).
- Code: `src/core/security/record_scope.ts` `scopeRecords` (the primitive);
  `src/core/security/scope_ledger.ts` (per-request ledger, `declareRecordless`,
  `assertEmissionScoped`, `assertDoorAnswerScoped`); `src/core/security/record_scope_doors.ts`
  (RECORD_SCOPE_POSTURE, total over the dispatch registry); `src/core/api/dispatch.ts`
  `judgeRecordScope`; `src/core/api/handlers/dd_utils_api.ts` (`gateLockTarget`,
  `get_record_jobs`); `src/core/api/activity.ts` `withholdForeignErrors`;
  `src/core/area/dashboard.ts` `activityAudienceOf`.

## Shape before

Every read door re-implemented "may this principal see this record"; several stopped at the
SECTION grant: `get_record_jobs` (existence oracle over other projects' records, foreign
operators' names, raw worker error text), `get_lock_status` / `update_lock_components_state`
(who is editing any record; `focus` planted locks on out-of-scope records and read-only
components; a free-string `section_id` reached the lock bind), the dashboard activity metric
(every writer's username and the write volume of sections the reader holds level 0 on).

## Shape after

- `scopeRecords(principal, hits | section+ids | BoundRows)` = section grant + projects +
  record ACL, asked of the real assembler; global admins unscoped. The assembler built WITH
  a principal is the same predicate.
- Ledger (dispatch opens one per request; ARMED in a test process / `DEDALO_DEV_MODE`, inert
  in production): a `scoped` door's `ok` to a non-admin that neither consulted the predicate
  nor declared a recordless answer → `internal.invariant`; an `admin_only` door's `ok` to a
  non-admin → `internal.invariant`; emitters refuse a record never admitted.
- `get_record_jobs`: + `principalCanAccessRecord`; out-of-scope ≡ missing → 403
  `perm.denied`. A FOREIGN job's `errors` → `[]` (status kept).
- Lock doors: section grant + record scope (integer id, else `request.invalid_options`) +
  component read grant; `focus` needs component write (≥ 2). Out-of-scope ≡ missing → 403.
  `delete_user_section_locks` stays ungated (WC-2026-10-23-own-lock-cleanup-ungated).
- `get_activity_metric` and the dashboard's `activity_30d`: only child sections the reader
  reads (level ≥ 1); `users` / `by_user` only for a global admin or a reader of the Activity
  section (dd542), else `users: []`, `by_user: {}`. An area whose sections the reader cannot
  read answers `null`.

## Keys a client can no longer send (effectively)

Lock/jobs `section_id` of an out-of-scope or non-integer record; `focus` on a read-only
component.

## Gates

`test/unit/scope_records_native.test.ts` (probes + behavioural matrix, zzsrd persona),
`test/unit/record_scope_doors_tripwire.test.ts` (derived census). Mutants red per leg:
jobs scope, lock scope, lock component, focus write, activity sections, activity per-user,
emitter no-op, door no-op.

## Addendum 2026-12-06 — the own-account widget branch (W12 crawl)

`dd_component_info.get_widget_data` on the actor's OWN user record (dd128, the
tool_user_admin statistics, WC-2026-11-10-own-user-activity-read) is scoped by identity,
not by the projects filter — like `read.get_data`'s own-account branch it now records the
admission on the request's scope ledger. Before, it neither consulted the predicate nor
admitted the record, so dispatch's scoped-door check refused the non-admin's answer
`internal.invariant` (dev/test only — the ledger is inert in production). Wire unchanged
for a correct request. Gate: `test/unit/user_self_record_permissions.test.ts` "own record
THROUGH DISPATCH" (the handler-direct legs skip the door check). Mutant red: admission removed.

## Addendum 2026-12-23 (RDA-646) — SEC7-095 on the write side

The frames of a main component the caller cannot read (level 0) were withheld from reads, but a save on the slot
could still write or delete them, and its answer returned them. That save, the unlink door included, is now
`perm.denied`; frames of mains the caller reads are unchanged. Gates: `test/unit/frame_sibling_scope_native.test.ts`.
