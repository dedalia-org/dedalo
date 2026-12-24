# WC-2026-12-24-retired-config-wire-fields — two wire fields of retired configuration keys

- **Date:** 2026-12-24 (RC deep audit, Phase C2: owner rulings J-2 and J-4).
- **Decision:** a setting that nothing applies is not published. The upload panel shows the rule the staging sweep
  really applies.
- **Code:** `src/core/api/handlers/system_info.ts`, `src/core/resolve/environment.ts`, `src/config/env.ts`
  (`RETIRED_IGNORED_KEYS`), `client/dedalo/core/services/service_upload/js/`.

| Response | Before | After |
|---|---|---|
| `dd_utils_api::get_system_info` | `session_cache_expire`: `DEDALO_SESSION_CACHE_EXPIRE` in minutes (180), applied by nothing | removed; `upload_abandoned_hours`: `STAGING_ORPHAN_TTL_MS` in hours (24) |
| `page_globals` | `DEDALO_NOTIFICATIONS`: 0 or 1, read by nothing | removed |

The frozen store still carries `DEDALO_NOTIFICATIONS`; the environment differential strips it on that side.

## Gates

`test/unit/system_info.test.ts`, `test/unit/config_boolean_refusal_native.test.ts` (the retired keys),
`test/parity/environment_differential.test.ts`, `client/dedalo/test/client/js/test_tool_upload.js`.
