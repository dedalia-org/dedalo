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
  The ledger forgets a key by CAPACITY too (the principal's own cap, or the process-wide
  backstop) inside that window; such a key is held in the per-principal EVICTION MEMORY, so
  its replay is refused `idempotency.replay_unavailable` (reason `evicted`, or
  `eviction_memory_overflow` once that memory overflowed), never executed again
  (f6f28dca3e / cb4808cf3c; RCY-124 leg in `client_idempotency_tripwire`).
- The hold is released only by an answer that carries `idempotent_replay: true` (the ledger's
  own answer) or a success; a replay refused before the ledger (413, auth, csrf) keeps it.

Gates: `client/dedalo/test/client/js/test_unsaved_guard.js` ('UNKNOWN-OUTCOME SAVE (RCX-035)'),
`test/unit/client_unknown_outcome_save.test.ts` (window < TTL, codes ⊂ classifier),
`test/unit/client_idempotency_tripwire.test.ts` (one pinned key-passing site).

## Addendum 2026-12-06 — a replay is bound to the ledger GENERATION (review fold)

The paragraph above said the server ledger was unchanged and that a replay inside the client
window is answered by the ledger. That held only within ONE server process: the ledger is
in-memory, so a restart (or a supervisor recycle) between the unknown outcome and the replay
left a new process with no entry for the key — the replay was a first attempt to it and
EXECUTED again, the very duplicate this entry exists to prevent.

- Server (`src/core/api/dispatch.ts`): `LEDGER_GENERATION` — one `crypto.randomUUID()` per
  process life. EVERY keyed authenticated answer (success and failure) carries it beside
  `csrf_token` as the extension key `ledger_generation`; unkeyed answers (every read) are
  unchanged. The rqo accepts `idempotency_generation` (`src/core/concepts/rqo.ts`; excluded
  from the request fingerprint, like the key). A ledgered request whose
  `idempotency_generation` names another generation AND whose key this ledger does not hold
  is refused `idempotency.replay_unavailable` (409) — never executed. The refusal carries no
  `details` on the wire (`coordinates.reason: 'ledger_restarted'` is log-only; the registry
  decides what reaches the wire). A key this ledger DOES hold is answered from it whatever
  generation the resend names (a stale snapshot is no reason to refuse a live entry). Absent ⇒
  not a replay claim ⇒ unchanged.
- Client (`data_manager.js`): the generation is SNAPSHOTTED ONCE per logical call, when it is
  SENT (the last one adopted). Attempt 1 is unstamped (a first attempt claims nothing);
  EVERY resend — attempts 2..n of the retry loop (`fetch_api` `resend_body`), the CSRF resend,
  every attempt of a replay — carries that snapshot as `idempotency_generation`, so a retry
  that crosses a restart is refused, not re-executed. The replay handle records `generation`
  — its own answer's `ledger_generation`, else the SNAPSHOT (never the page's latest: a
  concurrent call may have adopted a restarted process's generation meanwhile).
  `data_manager.replay` passes it as the resend snapshot. `component_common.is_replayable`
  refuses a handle with no generation (pinned: reload and check the record), and
  `replay_unavailable` was already never-replayable, so a restarted server's refusal pins the
  edit with nothing more sent.
- KNOWN LIMIT (stated, not fenced): a call sent before ANY generation was adopted (a page
  whose first keyed write is this one) has a null snapshot — its resends are unfenced, exactly
  the pre-RCX-035 behaviour. A page adopts a generation on its first keyed answer.

Gates: `client_idempotency_tripwire` §D2 (attempt 1 unstamped, 2..n carry the snapshot under
one key; a concurrent adoption of another generation moves neither the resends nor the handle;
the CSRF resend and every replay attempt carry the snapshot) and §E2 (keyed answers — success
AND failure — name the generation, unkeyed do not; live-generation replay answered; POSITIVE
CONTROL: unfenced resend after the ledger is gone executes again; THE FIX: first attempt on
ledger A, fenced resend after it is gone refused, writes nothing; stale generation for a held
key answered; generation outside the fingerprint), `test_unsaved_guard` (replay carries the
generation, the first attempt and the new operation do not; the handle carries the generation
the save was SENT to although a concurrent call adopted another; generation-less handle never
replayed; restarted-server refusal pins).

## Addendum 2026-12-11 — creation doors share the law; its ONE home is `unknown_outcome.js` (RCY-109/110/288)

- **Home moved.** The replay law (`UNKNOWN_SAVE_REPLAY_WINDOW_MS`, `NON_REPLAYABLE_CODES`,
  `is_replayable`) lives in `client/dedalo/core/common/js/unknown_outcome.js`;
  `component_common.js` re-exports `is_replayable` / `UNKNOWN_SAVE_REPLAY_WINDOW_MS` (the
  component save path is unchanged). `is_replayable` also refuses a hold marked `superseded`.
- **Creation doors (RCY-288).** Every client request that CREATES a record (`create`,
  `duplicate`, `add_new_element`, `add_child`: section create/duplicate, portal / select
  add_new_element, graph create, ts add_child, search + export presets, text_area note /
  reference, dataframe, print layouts, tag notes, the dev template) goes through
  `request_once(door_key, options)`: a keyed call (`retries` ≥ 2 → `idempotency_key`; the
  portal's `retries:1` — which carried NO key — is gone). Shape on the wire: the same body
  plus `idempotency_key`/`idempotency_generation`, exactly as a component save. An outcome-
  unknown failure is HELD per door key (`'<door>|<scope…>'`, e.g. `section.create|<tipo>`);
  the next call on that door REPLAYS the held body under its own key (the server answers the
  first execution), never sends a new create. A hold past the window or with a
  non-replayable code answers `{ok:false, held_unknown_outcome:true}` ONCE with nothing sent
  and is then released (nothing can resolve it; the next gesture is a deliberate creation).
- **Held edits stay pending (RCY-109/110).** A held component save counts as a pending edit
  (`has_pending_edit`, `pending_items`); a revert to the original value does not short-circuit
  while a hold is armed; a sibling instance's supersession releases a fully-superseded hold
  and pins (`superseded`) a partially superseded one — a pinned hold is never replayed.

Gates: `client_unknown_outcome_save` (constants read from `unknown_outcome.js`; the RCY-288
creation-door census — every `create`/`duplicate`/`add_new_element`/`add_child` body's first
transport is `request_once`, planted controls, mutation-checked), `test_unsaved_guard`
(UNKNOWN-OUTCOME CREATION: replay under the same key and verbatim body; another door key is
not answered by the held one; a real `create_section` twice after an unknown outcome creates
ONE record; a pinned hold answers once with nothing sent, then frees the door; the RCY-109
revert and RCY-110 sibling release/pin legs).

## Addendum 2026-12-13 — a replayed creation is SAID to be the earlier record (RCY-288 residual)

No wire change. A creation hold lives up to the replay window and survives in-app
navigation, so the gesture that replays it may be a DELIBERATE new creation minutes later.
When the ledger answers that replay from the earlier call (`idempotent_replay: true`),
`request_once` returns the envelope marked client-side `earlier_creation: {created}` (when
the earlier call was sent) and publishes ONE page notification for every door (label
`earlier_creation_replayed`, `${time}`): the record shown is the one the earlier attempt
created, nothing new was created, repeating the action creates another (the hold is
released, so it does). A door that rendered the answer's payload as the current state
(portal / select `add_new_element`, `tmp_api_response`) re-reads instead when marked. A
replay that EXECUTES (the original never landed) is the gesture's own creation: unmarked.
Gate: `test_unsaved_guard` (UNKNOWN-OUTCOME CREATION: the replayed answer is marked and said
once; an executed replay and a fresh creation are not; the real portal door re-reads).

## Addendum 2026-12-18 — a TOOL that creates records goes through the same door (RCZ-240/288)

No wire change. The tool actions that create records from one click now go out through
`request_once` (keyed, one hold per door and content), never `retries: 1`:
`tool_import_dedalo_csv`, `tool_import_files`, `tool_import_marc21` and `tool_import_zotero`
(`import_files`), `tool_import_rdf` (`get_rdf_data`) and `tool_posterframe`
(`create_identifying_image`). After a lost answer, repeating the action is answered from the
first call instead of importing again. A hold whose original is still executing is reported as
such (`earlier_creation.in_flight`) and nothing is sent.

Exempt, each with its reason in the gate: the acquisition commits (an unknown outcome locks
the panel until the operator decides), and the actions that create only their own run record
or converge (find, else create). Gate: `client_unknown_outcome_save` (the creating tools are
derived from the calls of their server code).

A held component SAVE can be asked about without running it too (`settle_unknown_save`, the
cataloging drop). `idempotency.abandoned`, to the probe or to a later replay, releases the hold:
the key can never run, so its edit stays pending and goes out as a new operation. Gates:
`test_unsaved_guard`, `test_tool_cataloging`.
