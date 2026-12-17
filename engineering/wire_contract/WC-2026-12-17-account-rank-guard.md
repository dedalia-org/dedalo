# WC-2026-12-17-account-rank-guard — a credential or authority field of an account that outranks the writer is read-only

- **Date:** 2026-12-17 (RC deep audit Phase C2 — Z2, RCZ-023; the RCX-154 escalation class).
- **Decision:** none new — the coordinator's fix direction for RCZ-023 ("the dd133/dd134 credential
  write must check that the target does not outrank the actor").
- Code: `src/core/security/permissions.ts` (`RANK_GUARDED_COMPONENTS`, `accountRank`,
  `targetOutranksWriter`, the cap in `getRecordComponentPermission`),
  `src/core/security/recovery_email_change.ts` (`assertTargetNotOutranking`, the record-write
  chokepoint).

## Shape before

A write of a dd128 credential or authority component on ANOTHER account was judged by the matrix level
and the record scope only. A user manager who is not a global admin, holding `(dd128, dd133|dd134|dd132)`
at 2 and sharing one project with a global admin, could set that admin's password, username or recovery
address (and then reset it) and log in as a global admin without any dd244 grant.
WC-2026-12-13-recovery-email-current-password said "no proof for an **administrator** writing another
account's dd134"; the code exempted any writer.

## Shape after

- **Rank:** global admin 2 > developer 1 > any other account 0 (root is a global admin).
- **The set:** every account transition (`ACCOUNT_TRANSITION_COMPONENTS`: dd131, dd132, dd133, dd134,
  dd244) and every dd128 authorization input (dd1725, dd515, dd330, dd478, dd692–dd695).
- **The rule:** on ANOTHER account whose rank is above the writer's, a component of the set answers
  level **1** (read) whatever the matrix grants — the edit form shows it read-only, a record-addressed
  save answers `perm.denied` (403). The record-write chokepoint applies the same rule to the doors that
  ask no pair (the whole-record write, a restore, an importer): `perm.denied`, nothing written. A global
  admin writer, an equal- or lower-ranked target, the writer's own record and a principal-less engine
  write are unchanged.
- **Wire:** a save that used to land now answers `perm.denied`; the context stamp of those fields on such
  a record answers permission 1 instead of 2. No new code, no new key.
- **Fixtures:** no frozen gate saves a dd128 credential of a higher-ranked account; no re-harvest.

## Gates

`test/unit/account_rank_guard_native.test.ts` (level, wire, chokepoint, set census; both halves
mutation-checked).
