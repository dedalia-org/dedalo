# WC-2026-11-30-replay-stamps-drain-time — a replayed obligation writes at the drain

- **Date:** 2026-11-30 (RC deep audit, RCX-104; owner default in REMEDIATION §3 W5).
- **Decision:** DEC-12 (gated: `test/unit/obligation_replay_dating_native.test.ts` — a task
  planted three days back, the target modified one day back, the replay's dd201 and TM row not
  older than the replay; `observer_refresh_data_native` REPLAY unit — the probe asks the stored
  instant, a second after the pick).
- **Shape before (TS):** the boot replay of a durable observer obligation (dd1604) rebuilt the
  entry with the STORED write instant and handed it to every derived write: the mirror's
  modified date (dd201, a plain SET) and its TM rows were dated at the original save. A failed
  drain waits for the next boot, so a target edited in between had its modified date and user
  moved backwards and its newest history row sorted older than the curator's.
- **Shape after (TS):** `obligation_ledger.ts` `entryOfPayload` stamps the entry at the drain
  (`now = new Date()`); the actor stays the stored writer's. The stored instant reaches only the
  `refresh_data` probe (`CascadeGuard.replay.since`, set per row by `replayGuardFor`): a slot
  written after the original save is not cleared from the stale payload. The TM rows of the
  original save are untouched (they were written by that save, at its time); the replay's
  derived rows and mirror values carry the replay time.
- **Response shape:** none (boot replay, no wire). Readers see a later dd201 / TM timestamp on
  replayed mirrors than before.
- **Gate reconciliation:** no frozen fixture covers a replay; no fixture change.
