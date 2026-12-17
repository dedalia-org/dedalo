# WC-2026-12-13-csrf-exempt-json-only — a CSRF-exempt action must arrive as JSON

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-314 / RCX-287, lane C2).
- **Decision:** REMEDIATION §0 — an exemption holds only while its premise does. The exempt
  actions carry no token because a cross-site page cannot send them, so the door makes that true.
- **Shape before:** the API body door parsed any `Content-Type`. A cross-site page could
  auto-submit `<form method=POST enctype=text/plain>` whose single field spells an RQO
  (`{"dd_api":"dd_utils_api","action":"login",…,"x":"` + `"}`). `dd_utils_api:login` is
  CSRF-exempt, so the visitor's browser stored the attacker's session cookie (login CSRF).
- **Shape after (TS):** `dispatch.ts runAuthGates` gate 0 (`refuseSimpleCrossSiteBody`): for
  every action in `CSRF_EXEMPT_ACTIONS`, an HTTP request whose `Content-Type` is not
  `application/json` (any parameters, any case) or is absent → `auth.csrf_failed` (403), before
  the session or anonymous gates and the handler, with no cookie set. The HTTP door threads the
  header as `ApiRequestContext.bodyContentType`. An in-process dispatch (MCP, jobs, tests) has
  none and is not gated. Non-exempt actions are unchanged: their token protects them, and the
  lock-release beacon (`text/plain`, token in the body) still works.
- **Census:** the engine's own callers of every exempt action already send
  `application/json` — `data_manager.js` and `api_transport.js` (login, start, environment,
  recovery), the service worker (`get_dedalo_files`), and the server-side master fetches
  (`code_manifest_pin.ts`, `ontology_manifest.ts`, `data_io_import.ts`).
- **Gate reconciliation:** `test/unit/csrf_exempt_json_only_native.test.ts` covers every exempt
  action (derived from `CSRF_EXEMPT_ACTIONS`) through `handleRequest`. `text/plain`,
  `text/plain;charset=UTF-8`, `application/x-www-form-urlencoded` and no type each get 403
  `auth.csrf_failed` with no `Set-Cookie`. The control sends `application/json` and
  `Application/JSON; charset=utf-8`, and login reaches its handler (`auth.login_failed`). No
  parity fixture sends a non-JSON body → no fixture change.

## Addendum 2026-12-17 — the EFFECTIVE token-free set (RCZ-112 / RCZ-276, lane Z2)

- **Shape before:** gate 0 covered only the declared `CSRF_EXEMPT_ACTIONS`. An ANONYMOUS
  caller runs every `NO_LOGIN_ACTIONS` member with no token (`runAuthGates` returns before
  `verifyCsrf` when there is no session), and a cross-site POST never carries the Lax session
  cookie, so it always arrives anonymous. `dd_utils_api:change_lang` (NO_LOGIN, not exempt)
  accepted a `text/plain` form and set the year-long `dedalo_lang` cookie the next login adopts.
- **Shape after (TS):** gate 0 keys on `runsWithoutCsrfToken(actionKey, anonymous)` =
  `CSRF_EXEMPT_ACTIONS` ∪ (`NO_LOGIN_ACTIONS` when the caller has no session). A non-JSON body
  for any of them → `auth.csrf_failed` (403), no `Set-Cookie`. With a session, `change_lang`
  is token-checked (gate 3) as before.
- **Census:** the login panel's language selector posts `change_lang` through
  `data_manager.request` (`application/json`). No other caller.
- **Gate reconciliation:** `csrf_exempt_json_only_native` iterates `CSRF_EXEMPT_ACTIONS ∪
  NO_LOGIN_ACTIONS`, pins `change_lang` in it and `runsWithoutCsrfToken` over the union, and
  adds a control (anonymous JSON `change_lang` → ok + `dedalo_lang` cookie). Mutant (gate on
  the declared set only) red. No parity fixture sends a non-JSON body → no fixture change.
