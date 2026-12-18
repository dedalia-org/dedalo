# WC-2026-12-13-idempotency-probe — the client settles a lost create by ASKING the ledger; a key never seen is closed

- **Date:** 2026-12-13 (RC deep audit RCY-288, owner ruling 2026-12-13 "Yes, resolve at once").
  Extends `WC-2026-08-28-idempotency-key` and `WC-2026-12-06-client-unknown-outcome-replay`.
- Code: `src/core/concepts/rqo.ts` (`idempotency_probe`), `src/core/api/dispatch.ts` Gate 4
  (`withIdempotency` → `closeProbedKey`, `refuseUnanswerableProbe`, the `abandoned`
  StoredResult), `src/core/errors/registry.ts` (`idempotency.abandoned`),
  `client/dedalo/core/common/js/data_manager.js` (`data_manager.probe`, `resend_handle`),
  `client/dedalo/core/common/js/unknown_outcome.js` (`start_settle`, `settle_once`, `take_hold`).

## Shape before

A create whose answer was lost was HELD by the client; the hold was resolved only by the
operator's next gesture at the same door, which REPLAYED it under its key — so a deliberate
"New" minutes later (after the operator had found the record the lost answer created) was
answered with that EARLIER record instead of creating one. There was no way to ask the ledger
what became of a key without running it: a replay of a key the ledger never saw EXECUTES.

## Shape after

- RQO `idempotency_probe: true` (optional, only `true`, outside the request fingerprint like
  the key and the generation). A probe is the replay handle's own bytes + key + generation +
  the flag. Gate 4 NEVER runs the handler for it:
  - key held → the stored answer, as for any replay (`idempotent_replay: true`), or the stored
    refusal (`outcome_unknown`, `in_progress` after the bounded twin wait, `replay_unavailable`);
  - key never seen, generation = this ledger's → the key is CLOSED (a tombstone entry, same TTL
    and per-principal bounds) and the probe answered **`idempotency.abandoned`** (409, conflict,
    not retryable, new code). The original, should it still arrive, is answered the same and
    never runs;
  - key never seen and unfenced (no generation) or fenced to another generation → refused
    `idempotency.replay_unavailable`, nothing closed or run;
  - a request the ledger does not cover (unkeyed, anonymous, an `idempotent` action, a read-only
    tool call) with the flag → refused `idempotency.replay_unavailable`, never run.
- Client: when a create door's call fails outcome-unknown, the hold is SETTLED AUTOMATICALLY,
  at once and with no click: `data_manager.probe` (background: no busy cue, no failure
  announced). Success → the earlier attempt created that record: hold released, notice
  `earlier_creation_settled`. `idempotency.abandoned` → nothing was created: released, notice
  `earlier_creation_none`. `outcome_unknown` / `replay_unavailable` → pinned (the next gesture
  says reload-and-check once and releases). Anything else (still running, the probe's own
  answer lost) → asked again after 2 / 5 / 15 / 30 / 60 s (repeating) while the hold is inside
  the replay window. So a later deliberate New always creates a new record.
- An operator who acts BEFORE the settle completes takes the hold: a probe in flight is awaited
  and its answer is the gesture's (the earlier record, marked `earlier_creation` and told once —
  `earlier_creation_replayed`); otherwise the gesture replays as before. A gesture replay
  answered `idempotency.abandoned` creates anew in the same gesture, under a new key. The
  section New still opens the earlier record under the notice (owner ruling 2).

Gates: `test/unit/client_idempotency_tripwire.test.ts` §E3 (held → answered, nothing runs;
never seen → abandoned + the late original refused, no record; unfenced / dead generation /
unkeyed → refused, nothing closed; different bytes → key_reused; positive control without the
flag executes), `client/dedalo/test/client/js/test_unsaved_guard.js` ('UNKNOWN-OUTCOME CREATION':
automatic settle → the next New creates a new record, abandoned, asked again, operator mid-probe,
pinned, the real section New door).

## Addendum 2026-12-13 — review fold (eviction memory, release, door refresh)

- **Eviction memory (server), per principal.** A ledger entry dropped for CAPACITY
  (per-principal or process-wide) while inside the TTL leaves its key in its PRINCIPAL's eviction
  memory (key → createdAt, pruned at the TTL, bounded at 4 × the per-principal entry cap). Such a
  key RAN here, so any request under it (a probe or a resend) is refused
  `idempotency.replay_unavailable`. A probe never answers `abandoned` for it: the client would say
  "created nothing" and the next New would make a second record. A resend never executes it again.
  If a principal's memory overflows (forgets a live key), then for one TTL every RESEND CLAIM of
  that principal (a fenced request, probes included) whose key is not held is refused instead of
  run or closed. A swept tombstone is remembered the same way, so the late original stays refused.
  Partitioning by principal confines load to the principal that causes it: one principal can
  neither forget another's keys nor block another's probes. Residual: an unfenced resend (no
  generation) of a key that was evicted and then forgotten still executes. That is the pre-probe
  residual (b), now bounded to an overflow of that principal's own memory.
- **Release (client).** A hold the probe cannot settle (`outcome_unknown`, `replay_unavailable`)
  or whose replay window closes is released with one notice (`earlier_creation_unknown`:
  reload and check) — the next deliberate New creates. A failure the LEDGER answered
  (`ok:false` + `idempotent_replay`) settles as "created nothing". An operator gesture taken
  while the hold is pinned still gets `held_unknown_outcome` once.
- **Door refresh (client).** `request_once(door_key, {on_settled})`: when the automatic settle
  finds the record, the portal/select field re-reads (`refresh_after_settle`) and the thesaurus
  parent re-reads its children (`ts_object.reload_children_after_add`, also the '+' button's
  own reload). A gesture waiting on a probe in flight shows the page's busy cue. Concurrent
  gestures on one hold share ONE replay (or the probe in flight): both get the earlier record,
  said once. On an `abandoned` replay both fall through to create, which is the same as a door
  with no hold.

Gates added: `client_idempotency_tripwire` §E3 (probe joins an in-flight leader; probe of an
ambiguous entry; idempotent action refused; evicted key → probe and resend refused; swept
tombstone still refuses `replay_unavailable`; a principal's memory overflow → its probe AND fenced
resend refused, another principal's memory untouched; positive control: another principal's
overflow leaves this one's probe definite), `client_unknown_outcome_save`
(refreshing doors pass an `on_settled` FUNCTION), `test_unsaved_guard` (released pinned hold, waited gesture
on a pinned probe, stored failure, on_settled, busy cue, double-click, silent probe failures),
`test_component_portal` (field re-reads by itself), `test_ts_object` (children re-read;
`reload_children_after_add` itself: page by value, cut level, no answer).

**2026-12-18.** The record-creating tool actions use this probe too: the list is the addendum
of that date in `WC-2026-12-06-client-unknown-outcome-replay`.
