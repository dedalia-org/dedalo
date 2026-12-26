# WC-2026-12-23-publication-host-rollback-running — a rollback longer than a request answers `running`, and names what it leaves

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-836, 838, 850).

## Shape before

- `publication_hosts.rollback_api` held its request until the host answered (120 s at most) and took `{name, api}`.
- The root row of `publication_hosts` `get_value` said nothing of a rollback.
- A probe path inside a `deleted` folder, or a folder of master files, was accepted.

## Shape after

- A rollback still going after the bounded wait answers `data: null`, `extend: {running: true}` and finishes
  detached, as `apply_rules` does. A second one on that host meanwhile is `resource.conflict`.
- New option `from`: the release the panel showed serving. The engine sends it to the agent as `X-Current-Release`;
  the agent refuses `current_changed` (409, nothing changed) when another one serves. Absent = not judged, as before.
- Root row: `rollback`, same shape as `rules_apply` (null, or `{state, at, text?}`). Both describe the pairing the
  row holds now: a name paired with another agent shows `null` (RDA-836).
- `apply_rules` and `probe` refuse when the name was paired with another agent while they ran.
- A probe path through a folder the media rules always refuse is refused, with the folder named (RDA-850).

## Reason

A rollback tries the previous release on the side, restarts and proves it: minutes. A cut request read as a failure,
and the retry toggled the API back.

## Fixture interaction (DEC-14b)

None: no parity fixture covers this widget. Gates: `test/unit/publication_host_widget_native.test.ts`,
`test/unit/publication_host_push_wait_client.test.ts`, `test/unit/publication_host_timeout_nesting.test.ts`,
`test/unit/publication_host_probe_native.test.ts`, `publication/host_agent/tests/release_install.test.ts`.
