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
