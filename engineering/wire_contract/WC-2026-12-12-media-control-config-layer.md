# WC-2026-12-12-media-control-config-layer — media_control reports what the configuration decides (`config_layer`), and the widget names an unconfigured install as such

- **Date:** 2026-12-12 (RC delta re-audit, C5 Wave A leftover: the media_control "(off)" label).
- **Decision:** owner ruling E6 (fail-closed default; the legacy `DEDALO_PROTECT_MEDIA_FILES=false`
  is ignored). DEC-12 gate: `test/unit/media_control_mode_label_client.test.ts`.
- **Shape before (TS):** `get_value` sent the raw keys (`config_mode`: the raw
  `DEDALO_MEDIA_ACCESS_MODE` string or null; `legacy_protect`) and the client derived the
  "Use config file value (…)" label from them: with no mode key it read `(off)` — while the
  fail-closed default `publication` was enforced. A typo'd value (`privat`) was shown verbatim.
- **Shape after (TS):** `get_value` adds `config_layer: { mode: 'private' | 'publication' | false,
  source: 'env' | 'legacy' | 'default' }` (`protection.ts` `resolveConfigLayerMode`: the mode the
  configuration decides with the ts_state override set aside, and which layer decided it —
  `default` = UNCONFIGURED). Additive: every earlier key is unchanged. The client labels the
  option from it only (`mode_view.js` `config_mode_label`): `unconfigured — fail-closed default:
  publication`, `private (legacy DEDALO_PROTECT_MEDIA_FILES)`, or the mode (`off` for false);
  a value without the key is `unknown`.
- **Reason:** the server owns the resolution (typos, the ignored legacy `false`); a client that
  re-derives it from raw keys drifts, and told an operator protection was off when it was on.
- **Gate reconciliation:** maintenance-widget payload, TS-only; no parity fixture.
- **Fixture interaction (DEC-14b):** none — no re-harvest.
