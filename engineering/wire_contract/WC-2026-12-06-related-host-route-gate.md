# WC-2026-12-06-related-host-route-gate — "who points at record N" needs the right to see N, judged at the route

- **Date:** 2026-12-06 (RC deep audit — RCX-123; lane W1).
- Code: `src/core/section/read_facade.ts` `assertRelatedHostReadable` (called by
  `readableRelationListHost` and `readableRelatedHosts`).
- Related: WC-2026-11-* relation-list inspector access; `principalCanAccessRecord`.

## Shape before

The host-record gate ran only when `sqo.mode === 'related'`: `get_relation_list` without an
sqo, or `related_search` whose sqo carried no mode, answered who points at a record outside
the caller's projects — or at a record that does not exist.

## Shape after

Both routes judge each host before reading: the section grant ≥ read, then (numeric id)
`principalCanAccessRecord`. A missing record and an out-of-scope record get the SAME
`perm.denied` (403) — no existence oracle. Whatever the sqo carries.

## Keys a client can no longer send (effectively)

A host the caller cannot read, by any sqo shape. The vendored client asks only about the
record it shows.

## Gates

`test/unit/relation_list_inspector_access_native.test.ts` "RCX-123" (no sqo; sqo without
mode; host mismatch source↔sqo — each for an in-scope, an out-of-scope and a missing id:
200 / 403 / 403). Mutant (route gate off) → red.

## Addendum 2026-12-13 — one host-record door, one id rule (C1 hand-off from the RCY-385 review)

The related-host gate (`read_facade.ts assertRelatedHostReadable`) judged the record scope only when
`canonicalizeStoredSectionId` returned a number — a zero-padded host (`'0123'`) came back a string,
the record scope was never asked, and the inverse query (`Number(section_id)`) answered record 123.
The references search (`builder_references.ts authorizeTargetHosts`) had already moved to the
query's rule. Both now go through ONE door: `security/record_scope.ts assertHostRecordReadable`
(host-section read grant, then the record scope of `concepts/section_id.ts hostRecordId` — the id
the query reads; not an integer = no record of ours, the grant alone answers). Wire: a padded host
outside the caller's scope is `perm.denied` on the panel / related_search routes as on the
references search. Gate: `search_references_leaf_native` "host-record door" (editor: padded and
plain out-of-scope host refused, own-project padded host answered, admin control). Mutant (string
ids skipped) red.

## Addendum 2026-12-13 (2) — a non-positive host is a record address (review fold)

The first addendum let `hostRecordId` return null for an id < 1 ("none can exist"), so the section
grant alone answered it — but root's record is `dd128/-1`: an editor holding `[dd128, dd128]` read
root's inverse list through `get_relation_list` / `related_search` (before the shared door,
`principalCanAccessRecord` refused it). `hostRecordId` now returns EVERY safe integer; the record
door refuses < 1 for every caller, global admins included (its documented order). null = not an
integer (an external remote id) only. The references search now refuses a non-positive target too
(it skipped it). Gate: `search_references_leaf_native` "NON-POSITIVE host" (global admin holding the
dd128 grant: -1, '-1', 0, '0' → perm.denied; positive control). Mutant (`id >= 1` restored) red.
OPEN: `dd_core_api gateRelatedHostRecords` (read Gate B / count `sqo.mode 'related'`) is a third
copy of the host judgement (`Number()` straight into the probe: NaN refused, '' read as 0) — its
working tree carries another lane's uncommitted RCY-022 batching edit, so it is not rewired here.

## Addendum 2026-12-13 (3) — the third copy rewired (C2, closes the OPEN above)

`dd_core_api gateRelatedHostRecords` (read Gate B / count `sqo.mode 'related'`) now reads each host
id by `hostRecordId` before its batched probe (`assertHostRecordsInScope`, RCY-022) — the rule of the
related_search route. Wire, count/read with a related sqo: a blank `''` host was judged as record 0
(403) and a non-integer host (`'Q42'`) reached the probe as NaN (500 `internal.unexpected`); both now
address no record of ours and the host-section grant (Gate B's section half) answers them, as on
related_search. A padded in-scope host (`'0123'`), an out-of-scope host in any spelling and a
non-positive host answer as before. Gate: `start_record_scope_native` "both related-host doors read
a host id by ONE rule" (6 spellings, count vs related_search equal; 200 ×3 / 403 ×3). Red on the
`Number()` reading ('' 403, 'Q42' 500).
