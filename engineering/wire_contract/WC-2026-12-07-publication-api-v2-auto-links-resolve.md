# WC-2026-12-07-publication-api-v2-auto-links-resolve — Publication API v2: `auto` links resolve when the cell arrives already parsed

- **Date:** 2026-12-07 (found reviewing TODO-109; the bug predates it).
- **Decision:** `publication/server_api/v2/src/services/resolve.service.ts` `autoLinkOf` accepts an
  already-parsed `{table, section_id}` object as well as its JSON text. Every row resolution sees
  has been through `utils/parse-json.ts` (`parseJsonStrings`: top-level rows of `records.service` /
  `search.service`, every fetched nested row), so the string-only check made `auto` a no-op on
  the real wire. Guards kept: `validateTableName` on the stored name, the integer `section_id`.
- **Shape before → after** (`resolve_relations` `"<col>":"auto"` and nested `"a.b":"auto"`; REST,
  `/batch`, MCP): the link object returned as stored → the linked rows (`[]` when the table was not
  published or the row is missing); a failed read on the linked table → `500`
  `relation-resolution-failed` with `relation:{path, target:"auto:<table>"}`, `path` `a.b` when
  nested (the WC-2026-12-07-publication-api-v2-resolve-failures-propagate contract, unreachable
  until now).
- **Unchanged:** a link whose table is not an identifier or whose `section_id` is not an integer is
  returned as stored (shape).
- **Compatibility:** none carried; the documented `auto` behaviour now happens.
- **Gate:** `publication/server_api/v2/tests/resolve-failures.test.ts` → *auto through the real read
  path* (GET record via `handler` + the `__setTestDbExecute` seam: top level, nested, nested failure
  path `hops.link`, parsed-object guards). The seam now hands out row copies (the read path mutates
  rows in place). No parity gate covers v2; no fixture re-harvest.
