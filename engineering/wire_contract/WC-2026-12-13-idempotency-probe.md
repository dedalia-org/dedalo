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
