# WC-2026-11-30-publication-host-push-reason — a failed API push names the host's reason, and a database the new release cannot read is its own reason

- **Date:** 2026-11-30 (install campaign C6, HEAD 844ef65d29: S1 Ubuntu 24.04 F1, S2 Debian 13
  F1 — First use › Push API releases failed on v2 because the MariaDB database named at init did
  not exist; the panel showed `publication_host.rejected` and nothing else, and the agent's
  refusal said `last: HTTP 429` where the release had answered `503` sixty times).
- **Shape before:**
  - agent `POST …/release/v2` refusal: `422 {reason: "scratch_health_failed", detail: "… (last:
    HTTP <status of the LAST poll>)"}` for every unhealthy scratch boot;
  - engine push record (`runtime` `apis.<api>.error`, the report's `hosts[].<api>.error`): the
    bare code `publication_host.rejected` / `publication_host.failed`; `detail` only for a
    bundle refusal;
  - lockstep panel row: `{host, api, engine, engine_kind, host_current, host_kind, last_push,
    state}`.
- **Shape after:**
  - **agent** (`publication/host_agent/src/releases/install.ts`): a scratch boot that ANSWERS
    its health route `503` with a body naming databases in state `error` is refused `422
    {reason: "scratch_database_unreachable", databases: [<names>]}` (names in MariaDB's plain
    alphabet only, at most 16, body read up to 16 KiB). Any other unhealthy boot stays
    `scratch_health_failed`. In both, `last` is the last answer that says something: the
    release's own rate limit (`429`) is counted beside it (`…; then its own rate limit, HTTP
    429, <n> times`) and never replaces it. `scratch_database_unreachable` is appended to the
    agent's closed lists (`REASON_CODES`, `RELEASE_REFUSAL_REASONS`) and to the engine twin
    `AGENT_REASON_SENTENCES` (so to `DETAIL_REASONS`, the values of `details.reason`);
  - **engine record**: for an answer error whose closed reason is known,
    `<code>:<reason>` (`publication_host.rejected:scratch_database_unreachable`), the same
    idiom as `bundle_refused:<reason>`; a reason outside the closed list, or none, keeps the
    bare code. The report's `detail` carries the ENGINE's sentence for that reason
    (`wire.ts` `recordedReasonSentence`), so `push_apis`'s `msg` reads `… the push failed on
    <host> v2 (<code>:<reason>: <sentence>)`. Never agent prose: the agent's `detail` stays
    log-only;
  - **panel row**: `+ last_push_reason: string | null` — that sentence when the last push
    failed and its record names a known reason, else null. The widget prints it as text under
    the Last push cell.
- **Compatibility:** an agent older than this change never sends the new reason; an engine
  older than this change reads it as `unspecified` (its `agentReason` admits closed-list
  members only) and records the bare code, as before. A runtime file written before the change
  holds bare codes: `last_push_reason` is null for them. No registry code, label or status
  changes.
- **Gates:** `publication/host_agent/tests/release_install.test.ts` (the 503 body, the 429
  after it), `test/unit/publication_host_wire_native.test.ts` (twin lists, `answerReason`,
  `recordedReasonSentence`), `test/unit/publication_host_api_reconcile.test.ts` (the record,
  the report, the row), `client/dedalo/test/client/js/test_publication_api_lockstep.js`.
