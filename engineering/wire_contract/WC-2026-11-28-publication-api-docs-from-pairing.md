# WC-2026-11-28-publication-api-docs-from-pairing — the publication_api widget's API docs buttons come from the paired publication hosts

- **Date:** 2026-11-28 (measured on a real install: the "Open API v2 docs" button opened the WORK
  host — 404 — while the paired publication host was elsewhere).
- **Decision:** none (bug fix; the panel already holds the pairing, nothing derived the button from it).
- **Shape before:** the `publication_api` maintenance widget value carried ONE launcher,
  `publication_api_v2_url` = `DEDALO_PUBLICATION_API_V2_URL` (http(s) OR root-relative); the client
  opened `<value>/docs`. A root-relative value (`/dedalo/publication/server_api/v2`) resolves against
  the work host, which never serves the v2 API.
- **Shape after:** the value gains two keys (additive; every earlier key unchanged):
  - `publication_api_docs`: `Array<{name, public_url, v2_docs_url, v1_docs_url, paths_from}>` — one
    entry per host in the publication-host registry, in registry order. `public_url` is the
    registry's origin (null → both urls null, no button). `v2_docs_url` =
    `<public_url><v2 path>/docs`; `v1_docs_url` = `<public_url><v1 path>/docu/ui/` or null when the
    host serves no v1 or that is unknown. The paths are `derive()` of the panel draft paired to the
    host (`paths_from: 'draft'`; v1 iff the draft serves it), else the agent's `DEFAULT_API_PATHS`
    with v1 unknown (`paths_from: 'default'`).
  - `publication_api_docs_problem`: `{store: 'registry'|'drafts', reason}` or null. An unreadable
    registry → `publication_api_docs: []` + the problem (never a silent "nothing paired"); unreadable
    drafts → every host with default paths + the problem.
  - `publication_api_v2_url` stays — the explicit override for a v2 API not paired through the
    panel — but is now only ever an ABSOLUTE http(s) address: `readPublicationApiV2Url` refuses a
    root-relative value at boot, loudly, with the reason (`null` on the wire).
  The client renders one "Open API v2 docs <name> <public_url>" button per entry (`(default path)`
  appended when `paths_from` is `default`), an "Open API v1 docs …" button when `v1_docs_url` is set,
  then the override button, then a note naming the unreadable store.
- **Reason:** the buttons must open the API where the paired publication host serves it; the engine
  already records that host's public origin at pairing (registry `public_url`) and the draft init
  derives its paths from.
- **Known limit:** a host whose declaration was hand-edited on the host (`site.api_paths`) is not
  visible to the engine — the agent reports no API paths yet; `paths_from` keeps the panel honest.
- **Gate reconciliation:** TS-only; the frozen `widgets_differential.json` fixture is not replayed
  by any live parity gate for this widget — no re-harvest, no fixture edit. Gates:
  `test/unit/publication_api_docs_native.test.ts` (builder, path source, the stores, override +
  root-relative refusal) and `test/unit/config_publication_api_users.test.ts`
  (`readPublicationApiV2Url`).

## Addendum 2026-11-29 — the WHOLE address list, on the docs entry and on the host row (clarity plan P4)

- Each `publication_api_docs` entry gains `urls`: `Array<{id, api: 'v2'|'v1', url, kind:
  'json'|'html'|'css'|'script'|'yaml', loaded_by: string|null}>` — every address `provision init`'s
  last screen fetches for that host (the agent's `provision/public_urls.ts` publicApiUrls, same
  entries, same order: v2 health, docs, openapi.yaml, the Swagger UI and Scalar pages and each file
  they load, then v1's `docu/ui/` when served). `[]` without a `public_url`. Its plain-words `what`
  is NOT on the wire: the client labels each entry by `id`.
- The `publication_hosts` widget's host row (WC-2026-10-03-publication-hosts-widget) gains
  `public_api`: `{urls (the same array), paths_from}` for any admin (public addresses, no topology),
  or `null` when the host has no `public_url` or the list could not be built (logged; the panel
  never blanks). The client renders it as a **Public API addresses** block on the host card:
  one row per entry, labelled `publication_hosts_api_url_<id, dots as '_'>` (runtime-built keys,
  each defined in every catalog), the address an http(s)-only link set as TEXT; `paths_from:
  'default'` adds the "default paths" row.
- Additive; every earlier key unchanged. Gates: `test/unit/publication_host_final_urls_native.test.ts`
  (the row's list == the URLs init fetched, in order, with init's ids; every id has its label),
  `test/unit/publication_host_widget_native.test.ts`, `test/unit/publication_api_docs_native.test.ts`,
  the client suite `test_publication_hosts.js`.

## Addendum 2026-11-29 (b) — the origin is init's, scheme and port included (review of e6049e099b)

- **Shape before:** a first pairing recorded `public_url` = `https://<the panel draft's site.domain>`.
  `provision init` builds its last screen from the vhost it judged on the host, and accepts a vhost
  on another port (8443) or without TLS (`http://`): the panel's addresses then were not the ones
  init fetched (the gate compared domain + path only, so it could not see it).
- **Shape after:** `scripts/publication_host_pair.ts` takes `--public-url <origin>` (add / replace,
  also with `--package`; a bare http(s) origin as the registry stores it, `isPublicUrlOrigin`, else
  exit 2). `provision init` passes its `siteOrigin` (final_screen.ts: `probeTarget(domain,
  vhost).origin`) on the pairing it runs AND on every pairing command it prints (one machine, two
  machines, the sealed package, the twin re-add). The record's `public_url` is
  `pair_flow.ts recordedPublicUrl`: what the registry already holds (a re-pair keeps it — the
  operator may have set it, behind a proxy) → the given `--public-url` → the draft's
  `https://<domain>`. The registry record's shape is unchanged.
- Gates: `test/unit/publication_host_final_urls_native.test.ts` (FULL origins compared, for 443 /
  8443 / http on 80 / http on 8080 vhosts), `test/unit/publication_host_pair_cli_native.test.ts`
  (`--public-url` recorded on add, kept on replace, malformed refused), the agent's
  `tests/init_pair.test.ts` (argv + every printed command), `tests/init_compare.test.ts`,
  `tests/init_run.test.ts`.
