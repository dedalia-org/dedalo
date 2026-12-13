# WC-2026-11-30-image-request-data-version — the image-update request refuses a database off the code's data version

- **Date:** 2026-11-30 (RC deep audit RCX-150, workstream W9).
- **Shape before:** `update_code` → `request_image_update` checked the walk (gates 1–6) and
  recorded the request whatever the installed data version was; the tree swap's U-04 door
  (`preconditions.ts requireDataVersionCurrent`) was never asked on the image channel.
- **Shape after:** a pending rung, a database ahead of the code, or an unreadable data
  version refuses `maintenance.action_refused` with `coordinates.reason:
  "data_version_not_current"` and `coordinates.data_version: "pending" | "ahead" |
  "unreachable" | "unknown"` (the U-04 rule minus its `data_version_` prefix); the message is
  the door's own sentence. Nothing is written. Label
  `update_code_image_refused_data_version_not_current` (master + every catalog).
- **Compatibility:** the client words refusals by `reason` with a generic fallback; an older
  client shows the generic sentence.
- **Gates:** `test/unit/image_update_request_native.test.ts` (RCX-150 describe: pending /
  ahead / unknown refused, nothing written; current control), `labels_tripwire`.
- **Fixtures:** none.
- **Open:** the host CLI's `check-target` (a DB-free leaf) does not ask the door yet.

**Addendum 2026-11-30 (W9 review S2-4):** the refusal id never reached the wire through `coordinates` (they never serialize). Superseded by WC-2026-11-30-image-request-refusal-details: `update.image_request_refused` with `details.refusal`; walk / data_version are log-only.

**Addendum 2026-12-11 (RCY-075, closes the Open line):** the host CLI
`scripts/ops/image_update_channel.ts check-target <tag>` now asks the RUNNING engine's
`GET /health` (its own `SERVER_UNIX_SOCKET`) for `data_version.state` once the walk is legal:
anything but `ok` exits 3 with `data_version_<state>` on stdout (the same ids as the panel
door); no socket / no answer / no verdict → `data_version_unknown` (fail closed). The walk
refuses first. deploy/dedalo-image-update.sh reads exit 3 generically ("the engine refuses …:
<id>"). Gate: `test/unit/image_update_channel_native.test.ts` (RCY-075 describe, a stub /health
per state on a scratch socket).
