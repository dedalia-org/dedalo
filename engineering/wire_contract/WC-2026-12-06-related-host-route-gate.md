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
