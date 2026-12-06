# WC-2026-12-06-frame-target-scope-and-bounded-caches — frame-target deletes key the record scope; vision proposals never re-run; the structure-context cache is bounded

- **Date:** 2026-12-06 (RC deep audit — lane W2: RCX-127, RCX-162, RCX-163).
- Code: `src/core/relations/dataframe.ts` (`assertFrameTargetsInRecordScope`),
  `src/core/resolve/structure_context.ts` (`memoizeCore`, `MAX_CORE_CACHE_ENTRIES`,
  `structureContextCacheSize`), `src/core/api/dispatch.ts` (`ACTION_IDEMPOTENCY`),
  `tools/tool_identify/js/tool_identify.js` (`VISION_PROPOSALS_TIMEOUT_MS`).

## Shapes before → after

| Finding | Before | After |
|---|---|---|
| RCX-127 | `delete_target` / `delete_target_if_orphan` checked the target SECTION's write grant only: a non-admin editor emptied frame-target records of projects they cannot see | every EXISTING target id must pass `scopeRecords` (grant + projects + record ACL; global admins unscoped); one outside → 403 `perm.denied`, nothing unlinked, nothing wiped. Dangling targets (no row) are never refused |
| RCX-162 | structural-core cache keyed by the client's `section_tipo`+mode, unbounded: a heap entry per invented pair | a tipo with no ontology node is served but never memoized; count cap 10 000, oldest tenth dropped |
| RCX-163 | `dd_identify_api:get_proposals` ledgered `idempotent`; the client's 5 s default timeout aborted and RESENT a vision call (photo sent off-host and charged twice) | ledgered `mutating` (a resend replays the recorded answer); the client waits 180 s, one try, when `vision` is on |

## Gates

`test/unit/scope_records_native.test.ts` §B (frame target out of scope → `perm.denied`, data
kept; dangling-only target → no refusal; invented section tipos → cache size unchanged),
`test/unit/client_idempotency_tripwire.test.ts` (ceiling no longer lists `get_proposals`).
Mutants red: frame-scope, core-cache.
