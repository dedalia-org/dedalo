# WC-2026-12-06-client-unknown-outcome-replay — a component save whose outcome is unknown is replayed under its OWN key, never re-sent anew

- **Date:** 2026-12-06 (RC deep audit RCX-035; lane W12). Client-side completion of
  `WC-2026-08-28-idempotency-key` (the server ledger is unchanged).
- Code: `client/dedalo/core/common/js/data_manager.js` (`replay` handle on a stamped call's
  failure envelope; `data_manager.replay`), `client/dedalo/core/component_common/js/component_common.js`
  (`keep_unknown_outcome`, `is_replayable`, `replay_unknown_save`, `UNKNOWN_SAVE_REPLAY_WINDOW_MS`).

## Shape before

A save refused `idempotency.in_progress` / `idempotency.outcome_unknown` /
`idempotency.replay_unavailable` (409 — the server cannot vouch the first attempt did not run)
was registered as failed and its `changed_data` sent again, prepended to the NEXT save, under
a FRESH `idempotency_key`. The ledger saw a new operation and executed it: a literal insert
(`id:null`) was stored twice.

## Shape after

- `data_manager.request` attaches to the failure envelope of a stamped call a non-enumerable,
  frozen `replay` handle `{idempotency_key, body (the exact string sent), options {url,
  timeout, retries} (resolved), created}`. `data_manager.replay(handle)` re-sends that body
  under that key — the server fingerprint (body minus key and csrf token) is identical, so the
  ledger answers the ORIGINAL's outcome (`idempotent_replay: true`), runs it once if it never
  landed, or refuses it again as unknown. The single call site that passes a key is pinned by
  `client_idempotency_tripwire`.
- A component holds an unknown-outcome save (`self.unknown_outcome_save`). Its next save
  sends the held request ALONE, verbatim; a newly requested edit waits (registered unsaved)
  and goes out afterwards as its own operation under a new key.
- Never replayed (nothing sent, edit stays pinned, the policy message repeats):
  `idempotency.outcome_unknown` and `idempotency.replay_unavailable` (the ledger repeats them
  for that key), and any hold older than `UNKNOWN_SAVE_REPLAY_WINDOW_MS` (10 min — strictly
  inside the server's `IDEMPOTENCY_TTL_MS` 15 min; past the TTL a replay would EXECUTE).
- The hold is released only by an answer that carries `idempotent_replay: true` (the ledger's
  own answer) or a success; a replay refused before the ledger (413, auth, csrf) keeps it.

Gates: `client/dedalo/test/client/js/test_unsaved_guard.js` ('UNKNOWN-OUTCOME SAVE (RCX-035)'),
`test/unit/client_unknown_outcome_save.test.ts` (window < TTL, codes ⊂ classifier),
`test/unit/client_idempotency_tripwire.test.ts` (one pinned key-passing site).
