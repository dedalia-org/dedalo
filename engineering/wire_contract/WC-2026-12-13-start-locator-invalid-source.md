# WC-2026-12-13-start-locator-invalid-source — a deep-link locator that is not a JSON object is a caller fault

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-127, lane C2).
- **Decision:** REMEDIATION §0 — a malformed request part is refused with its registered code at
  the door that reads it.
- **Shape before:** `dd_core_api start` parsed the URL var `search_obj.locator` with an unguarded
  `JSON.parse`. A truncated, copy-pasted or mail-mangled deep link (`?locator={bad`) threw a
  `SyntaxError`, answered as `internal.unexpected` (500) with an error-severity log line, while
  every other malformed deep-link part (a bad lang, an out-of-scope record) was refused typed.
- **Shape after (TS):** `deepLinkLocator` (dd_core_api.ts): absent or empty → no locator; a JSON
  object (or an object a programmatic caller sends) → that object; anything else (not JSON, an
  array, a number, `null`, a string) → `request.invalid_source` (400), message "start: the deep
  link locator (search_obj.locator) is not a JSON object", coordinates `{param:
  'search_obj.locator'}` — never the value.
- **Census:** every other `JSON.parse` of request input under `src/core/api`, `src/core/tools`
  and `tools/*/server` is already in a `try` (session_save, poll handle, media_zip, import).
- **Gate reconciliation:** `test/unit/start_deep_link_native.test.ts` (five malformed locators →
  400 request.invalid_source; a well-formed locator still opens its record in edit). No parity
  fixture sends a malformed locator → no fixture change.
