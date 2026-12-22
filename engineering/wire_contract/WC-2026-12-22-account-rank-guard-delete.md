# WC-2026-12-22-account-rank-guard-delete — an account that outranks the caller is not deleted by them

- **Date:** 2026-12-22 (RC re-audit, finding G1-R2-security-core-1).
- **Decision:** none new — the rank rule of WC-2026-12-17-account-rank-guard, asked at the delete door.
- Code: `src/core/section/record/delete_door.ts` (`assertNoAccountOutranks`),
  `src/core/security/permissions.ts` (`accountOutranksWriter`, the one rank comparison).

## Shape before

The rank guard judged component writes. The record delete was judged by the section level and the record
scope only: a user manager who is not a global admin, holding dd128 at 2 and sharing one project with a
global admin, could delete that admin's account, or empty it (`delete_data`).

## Shape after

- A delete request (`delete_record` or `delete_data`, by record or by search) whose targets include an
  account of a higher rank than the caller (global admin 2 > developer 1 > others 0) answers
  `perm.denied` (403). It is judged before the first write: NOTHING of the request is deleted.
- Unchanged: a global admin caller, an equal- or lower-ranked account, every other section.
- No new code, no new key. No frozen fixture deletes an account; no re-harvest.

## Gates

`test/unit/account_rank_guard_native.test.ts` section F (red without the guard).
