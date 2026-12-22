# WC-2026-12-20-update-status-restore-points-check — unreadable restore points are named, never an empty list

- **Date:** 2026-12-20 (code-health register P2-19).

## Shape before

`update_code` `get_value` → `consumer.restore_points` was `[]` whenever ONE restore point's
facts could not be read, or the backup root could not be listed: the same answer as "this
installation has no restore points". The restore and delete actions answered "Unknown restore
point" for every name.

## Shape after

- `consumer.restore_points` lists every READABLE point (shape of each entry unchanged).
- When anything could not be read, `consumer.checks` carries one more entry
  `{id: 'restore_points', state: 'unknown', detail}` — `detail` names each unreadable point and
  why (`<name>: <error>; …`), or the backup root's own failure. No such check when everything
  was read. Labels `update_code_check_restore_points`, `update_code_note_restore_points_unknown`.
- The client (`render_update_status.js`) reads that check: when it is present the Restore
  points fold says `unknown` (`update_code_state_unknown`) with the note and the detail —
  never "None" / "No previous code backup on disk"; a partial listing shows its points AND the
  `+ unknown` (gate: `test_update_code.js`).
- The restore and delete actions, and the retention prune, read the same listing: an
  unreadable backup root now FAILS (`update.failed`) instead of answering "unknown restore
  point" / deleting nothing silently.

## Reason

"None" was a false answer: the operator was told there was nothing to roll back to, and a
restore by name was refused as unknown.

## Fixture interaction (DEC-14b)

None: no parity fixture covers the update panel. Gate:
`test/unit/restore_points_listing_native.test.ts` (L1–L6: the listing, the panel through
`consumerStatus`, the delete door, the labels); the door is registered in
`engineering/authoritative_readers.json`.
