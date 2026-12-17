# WC-2026-12-17-check-config-state-allowlist — check_config serves an allowlisted projection of the runtime state

- **Date:** 2026-12-17 (Phase C2, RCZ-150; RCY-228 class).
- Code: `src/core/area_maintenance/widgets/check_config.ts` (`SERVED_STATE_KEYS`, `servedStateOf`,
  `computeCheckConfig`).

## Shape before

`check_config` `get_value` (and its eager catalog value, WC-027) carried `data.state` = the whole
`ts_state.json` object, including the installer's `information` / `info_key` — the v6
password-encryption material an operator types when moving a v6 install — to every maintenance
admin, developers included.

## Shape after

`data.state` holds only the allowlisted keys that are present: `maintenance_mode`,
`notification`, `areas_deny`, `areas_allow`, `menu_skip_tipos`, `media_access_mode`,
`install_status`. `information` and `info_key` are never served; a key added to the state file
later is withheld until it is named in `SERVED_STATE_KEYS`. The vendored client reads no key of
`data.state`, so nothing it renders changes.

## Gates

`test/unit/maintenance_widget_secret_state_native.test.ts` — both secret keys planted with
canaries in the suite's scratch state file: the maintenance catalog (every eager value) and every
widget's `get_value` carry neither canary nor key name; control: a canary in an allowed key is
seen. Mutant (whole state served again) red.
