# WC-2026-12-23-publication-host-apply-rules-running — an apply longer than a request answers `running`

- **Date:** 2026-12-23 (publication host timeouts, owner ruling 2026-12-23).

## Shape before

- `publication_hosts.apply_rules` held its request until the host answered. `extend` was `{probe}`.
- The root row of `publication_hosts` `get_value` said nothing of an apply.

## Shape after

- An apply still going after the bounded wait (`pushAnswerWithinMs`, at most 60 s) answers
  `data: null`, `extend: {probe: null, running: true}` and finishes detached, as `push_apis` does.
  One that ends in time answers as before, plus `running: false`.
- Root row: `rules_apply`, null or `{state: 'running', at}` or `{state: 'ok' | 'failed', at, text}`:
  the last apply of that host in this server process. Not served to an admin who is not root.
- A second `apply_rules` for a host whose apply still runs is `resource.conflict`.
- The client polls the row until the round ends and shows `text` (`push_wait.js` `follow_rules`).

## Reason

Root's service on the host may take minutes (a busy web server, a rollback); the engine now waits
for it, and no browser request lives that long. A cut request read as a failure of rules that were
then applied.

## Fixture interaction (DEC-14b)

None: no parity fixture covers this widget. Gates: `test/unit/publication_host_widget_native.test.ts`,
`test/unit/publication_host_push_wait_client.test.ts`,
`test/unit/publication_host_timeout_nesting.test.ts`.
