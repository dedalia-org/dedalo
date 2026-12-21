# WC-2026-12-20-serve-code-capabilities — `serve_code` tells the panel what its user may do

- **Date:** 2026-12-20 (code-health register P3-11).

## Shape before

`serve_code` `get_value` → `{is_a_code_server, code_server}`. The panel rendered the three
release BUILD buttons for every maintenance administrator; the build door
(`serve_code.build_version_from_git_master`, class `release_build`) refuses everyone but the
superuser.

## Shape after

- `data.capabilities: { build_release: boolean }`, on both answers (code server or not):
  the build door's own superuser rule applied to the requesting principal
  (`door_class.ts` `passesDoorSuperuserRule`). A projection: the door still enforces it.
- The client mounts no BUILD button when `build_release` is not `true`; the build rows still
  show what is on disk.

## Reason

A control the server can only refuse is not a control; the panel showed root-only actions to
users who could not use them.

## Fixture interaction (DEC-14b)

None: no parity fixture covers this widget. Gate: `test/unit/serve_code_widget_native.test.ts`
(P3-11 + the non-code-server payload).
