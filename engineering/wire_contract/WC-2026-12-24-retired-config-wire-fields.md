# WC-2026-12-24-retired-config-wire-fields — four wire fields of retired configuration keys

- **Date:** 2026-12-24 (RC deep audit, Phase C2: owner rulings J-2, J-4 and OQ-4).
- **Decision:** a setting that nothing applies is not published. The upload panel shows the rule the staging sweep
  really applies.
- **Code:** `src/core/api/handlers/system_info.ts`, `src/core/resolve/environment.ts`, `src/config/env.ts`
  (`RETIRED_IGNORED_KEYS`), `client/dedalo/core/services/service_upload/js/`.

| Response | Before | After |
|---|---|---|
| `dd_utils_api::get_system_info` | `session_cache_expire`: `DEDALO_SESSION_CACHE_EXPIRE` in minutes (180), applied by nothing | removed; `upload_abandoned_hours`: `STAGING_ORPHAN_TTL_MS` in hours (24) |
| `page_globals` | `DEDALO_NOTIFICATIONS`: 0 or 1, read by nothing | removed |
| `tool_transcription::get_model_sources` (WC-2026-08-13-transcription-status-panel) | `allow_hub`: `DEDALO_AI_MODEL_ALLOW_HUB`; `true` took the browser off the local store and onto a hub its page may not reach | removed: the browser reads the local store, always |
| `dd_area_maintenance_api::get_widget_value`, `ai_models` (WC-2026-08-13-maintenance-ai-models-widget) | `hub_allowed`: the same key | removed |

`page_globals.dedalo_data_nolan` stays, always `lg-nolan`: `DEDALO_DATA_NOLAN` is retired too (OQ-5) and the
value is the constant `DATA_NOLAN` (`src/core/ontology/ontology_tipos.ts`).

The frozen store still carries `DEDALO_NOTIFICATIONS`; the environment differential strips it on that side.

## Gates

`test/unit/system_info.test.ts`, `test/unit/config_boolean_refusal_native.test.ts` (the retired keys),
`test/unit/tool_transcription.test.ts`, `test/unit/environment_view.test.ts`,
`test/parity/environment_differential.test.ts`, `client/dedalo/test/client/js/test_tool_upload.js`.
