# WC-2026-11-30-update-code-run-readiness — the update-code panel reports the run door's own block (`update_run` check)

- **Date:** 2026-11-30 (RC deep audit RCX-302, workstream W9).
- **Shape before:** `update_code` consumer status `checks[]` had no line for the run
  journals: `ready: true` while the run door (`startPlannedRun` → `refuseWhileInFlight`)
  refused `restore_pending` / `run_in_flight` (a run in flight, a torn journal, an
  unclosed `NEEDS_DB_RESTORE`).
- **Shape after:** `checks[]` gains `{id: "update_run", state: "ok" | "blocked", detail?}`,
  placed after the operator lines. `detail` (blocked only) is a fact, never a sentence:
  `<reason>/<run_id>/<state>` with reason `restore_pending` | `run_in_flight`, or
  `journal_unreadable//<file or runs root>` (a torn journal, or a runs root that cannot be
  listed — blocked, never `unknown`, since the door cannot prove idle there either). Both
  the door and the line read `run/journal.ts runDoorBlock`, so they cannot disagree.
  `ready` follows (`false` while it is blocked). Label `update_code_check_update_run`
  (master + every catalog).
- **Compatibility:** the client renders an unknown check id generically (label + state);
  no client change is required. A newer client may word the remedy
  (`bun run update abort <note>`) from the reason.
- **Gates:** `test/unit/update_status_run_door_native.test.ts` (every RunState: blocked
  exactly when the door refuses, and with the door's rule; torn, unlistable, closed;
  `ready:false`), `update_status_native` (every id carries a label), `labels_tripwire`.
- **Fixtures:** none (no parity gate reads the consumer status).
