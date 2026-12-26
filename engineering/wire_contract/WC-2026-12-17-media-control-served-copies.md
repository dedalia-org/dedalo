# WC-2026-12-17-media-control-served-copies — media_control reports the Apache served copy beside nginx's, and a hand-edited override as stored

- **Date:** 2026-12-17 (Phase C re-audit, RCZ-029; Z5 hand-over of RCZ-254).
- **Decision:** the E4 / RCX-245 layout (owner ruling 2026-12-10). On an installer instance,
  Apache, like nginx (RCX-087), serves a ROOT-OWNED COPY of the generated rules, and a mode
  change reaches the gate only when root refreshes it. DEC-12 gates:
  `test/unit/media_control_mode_native.test.ts` (RCZ-029 describe),
  `client/dedalo/test/client/js/test_publication_hosts.js` (MEDIA_CONTROL rows),
  `test/unit/operator_sudo_commands_tripwire.test.ts` (the note's refresh clause is judged).
- **Shape before (TS):** `get_value` → `rules.apache` was the engine's `.htaccess` status only,
  and `rules.nginx.served_copy` was the only served-copy verdict. `custom_override` was the
  PARSED override, so a hand-edited typo read as the fail-closed `publication` with no trace of
  what was stored. The `set_media_access_mode` message said "The Apache .htaccess applies
  immediately".
- **Shape after (TS):** `rules.apache.served_copy` has the same shape as
  `rules.nginx.served_copy`: `{ kind: 'none' }`, or `{ kind: 'checked', up_to_date, paths,
  refresh_command? }` (`refresh_command` is set only when the copy is stale; it is the
  `--refresh-units` verb line). `custom_override_stored` (any JSON) is present ONLY when
  `ts_state.json` holds a value the widget never writes (anything but null / `false` /
  `'private'` / `'publication'`). It is shown verbatim, and `custom_override` stays the
  reading in force. Additive: every earlier key is unchanged. The mode-change `msg` no longer
  says "applies immediately":
  - On an installer instance it names each web server whose copy is behind, with the refresh
    clause.
  - Without an installer copy it keeps the nginx reload note, and says Apache applies the
    change on the next request only where the site reads the `.htaccess` directly.
- **Reason:** the panel reported a protection change as live while every unpublished file stayed
  publicly fetchable until root refreshed Apache's copy.
- **Gate reconciliation:** maintenance-widget payload, TS-only; no parity fixture.
- **Fixture interaction (DEC-14b):** none — no re-harvest.

## Addendum 2026-12-24 — a native host without a copy record is told to refresh root's copy (RDA-876)

"Without an installer copy it keeps the nginx reload note" (above) no longer holds. The single-unit sites include
root's copy too, and the engine cannot see it there, so a reload alone re-read the previous rules. The `msg` now says
the copy must be rendered again (`dedalo-media-rules.sh --require-source --reload`); the reload is stated only for a
site that reads the engine's own files. Text only: the payload is unchanged.

## Addendum 2026-12-17 — `custom_override_stored` follows the override grammar (df20692a7d)

The condition above was a second copy of the override grammar (the values the widget itself
writes). Now `custom_override_stored` is present ONLY when `ts_state.json` holds a value the
ONE grammar does not admit — protection.ts `storedOverrideState`, the parser the resolver uses:
`'private'` / `'publication'` / `false` / `'false'` / `'off'` / `'0'`, trimmed; an empty string
counts as no override. Wire: a hand-written but valid value (`'off'`, `'0'`, `' private '`) is
no longer flagged — `custom_override` shows its reading; a typo or `true` still is, beside the
fail-closed `publication` in force. Gate: `media_control_mode_native` (`'off'` not flagged,
`true` shown verbatim).

## Addendum 2026-12-24 — a hand install is not given the installer's refresh command (RDA-1047)

`refresh_command` held `install.sh --refresh-units` on an instance installed from the by-hand page too, and the verb
refuses an instance with no install record. When the writable-roots manifest carries the by-hand stamp
(`stamp: "manual"`), `refresh_command` and the mode-change `msg` now hold words instead of a command line: run
`dedalo-media-rules.sh` as the manual prints it. The key and its condition (only when stale) are unchanged. Gate:
`media_control_mode_native`.
