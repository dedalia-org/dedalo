# WC-2026-12-23-publication-host-rules-rolled-back — a rules push undone at the reload is a failure

- **Date:** 2026-12-23 (RDA-411). Agent → engine wire (`POST /v1/rules/apply`).

## Shape before

Root's oneshot rolled the include back when the web server died at the reload, but the agent
answered as for an owed reload: `applied_hash: <the new hash>`, `reload_pending: true`.

## Shape after

The refusal `reload_failed` (`HostActionFailedError`), detail
`{reload, restored, active}`: how the reload ended, what stands now (`restored`), and whether the
web server is up again (`active`). No applied hash, no pending reload. The audit line is
`failed` / `reload_failed` with the same facts under `reload`, `restored`, `rollback`.
`GET /v1/status` answers as applied only an include root itself wrote (RDA-455).

## Reason

Re-applying a "pending" include is the one act that takes the server down again.

## Fixture interaction (DEC-14b)

None. Gates: `publication/host_agent/tests/rules_apply.test.ts`, `rules_apply_main.test.ts`,
`status.test.ts`.

## Addendum 2026-12-24 — the engine passes the ending on (RDA-1442)

The engine dropped `restored` and `active`: the panel read `details: {reason: "reload_failed"}`
whether the public site was up or down. On a `reload_failed` answer with `restored`
(`previous` | `removed`) and a boolean `active`, `publication_host.failed` now carries
`details.reason` = `reload_failed_rules_restored` (up again) or `reload_failed_web_server_down`.
Any other `reload_failed` is unchanged. The row's `rules_apply.text` and `rollback.text` of a failed
round say the engine's sentence for the reason, not the bare registry message.
Gates: `test/unit/publication_host_wire_native.test.ts`, `publication_host_widget_native.test.ts`.
