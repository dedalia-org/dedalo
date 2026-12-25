# Dédalo JSON API v1

> See also: [RQO field mapping](RQO_FIELD_MAPPING.md) · [The diffusion engine](../diffusion/native_engine.md) · [Class reference](classes/dispatch.md)

This page describes the JSON API entry point, the Request Query Object (RQO) format that callers send, and the API classes and actions the server implements.

The single source of truth for what the API can do is the `ACTION_REGISTRY` map in `src/core/api/dispatch.ts`. It explicitly binds every `(dd_api, action)` pair to a handler; a pair that is not registered simply does not exist, and is refused at the first gate. There is no dynamic method lookup and no autoloader fallback.

## API entry point

- HTTP POST with a JSON body. The Bun server accepts the RQO on two paths (`src/server.ts`, `API_PATHS`):
  - `/api/v1/json` — the direct path.
  - `/dedalo/core/api/v1/json[/]` — the alias the client computes relatively from its page URL (`data_manager` fallback `../api/v1/json/`).
- `Content-Type: application/json`.
- The endpoint is a native Bun route; there is no per-request script file to address.

A minimal call:

```bash
curl -X POST \
  -H "Content-Type: application/json" \
  -d '{"dd_api":"dd_core_api","action":"start","options":{"menu":true}}' \
  https://your-host/api/v1/json
```

## How the endpoint handles input

- The endpoint reads the JSON body and validates it against the RQO Zod schema (`src/core/concepts/rqo.ts`).
- Multipart uploads are handled by a dedicated branch of the API path in `src/server.ts`, which routes the form data into the media ingest pipeline rather than into the JSON dispatcher.
- The dispatcher (`dispatchRqo`) runs the request through the gates below before reaching a handler.

## Security gates

Every request passes through the gates in `dispatchRqo`, in this order:

1. **Allowlist** — the `(dd_api, action)` pair must be explicitly registered in `ACTION_REGISTRY`; otherwise the request is refused with *"Undefined or unauthorized method (action)"*.
2. **Authentication** — a session is required unless the action is in `NO_LOGIN_ACTIONS`: the actions the [action index](#api-classes-and-actions-from-the-action-registry) marks `optional` in its *Session* column.
3. **Maintenance** — while maintenance mode is on, every session but root's is refused with `auth.maintenance`, except for the caller's own login, logout, login form and language. A caller without a session keeps the login and the read-only no-login actions; a password reset is refused.
4. **CSRF** — a caller with a session must present a valid CSRF token (constant-time compare) in the `X-Dedalo-Csrf-Token` header unless the action is in `CSRF_EXEMPT_ACTIONS`. A caller without a session reaches only the no-login actions, and runs them with no token check; any token-free call must arrive as `application/json`. The [action index](#api-classes-and-actions-from-the-action-registry) gives the rule per action. A CSRF failure answers `error.code: 'auth.csrf_failed'` (HTTP 403 — the code's category is `permission`) plus the session's current `csrf_token` — the shape the client's transparent retry keys on.
5. **Idempotency** — a request that writes and carries an `idempotency_key` runs once: a resend with the same key gets the first answer and does not write again.
6. **Request-scoped language** — the handler runs inside a language context (`AsyncLocalStorage`, `src/core/resolve/request_lang.ts`) seeded from the session, so a user's language choice takes effect on the next request without a caller passing it explicitly, and one caller's language never bleeds into another's request.
7. **Per-action permission gates** — each handler resolves the caller's `Principal` and checks section/component permission levels before any DB work (read requires level ≥ 1, write ≥ 2).

Authentication is Argon2id (via `Bun.password`) over rotating, server-side sessions (`src/core/security/`). Sessions are carried by an HTTP cookie; the CSRF token rides in the response body.

## Request Query Object (RQO): shape and rules

The API expects a normalized object validated by `rqoSchema` (`src/core/concepts/rqo.ts`). Its core fields are:

- `dd_api` (string) — API class to dispatch to (e.g. `dd_core_api`, `dd_utils_api`). Defaults to `dd_core_api`.
- `action` (string, required) — action to run on that API class (e.g. `start`, `read`, `save`).
- `source` (object) — the request target (`model`, `tipo`, `section_tipo`, `section_id`, `mode`, `lang`, `action`, `view`, plus pass-through keys).
- `api_engine` (string) — resolution engine name (defaults to `dedalo`).
- `sqo`, `show`, `search`, `choose` (objects) — search and display configuration objects (each carries a `ddo_map` and optional `sqo_config`).
- `options` (object) — heterogeneous payloads (file metadata, flags, auxiliary data).
- `data` (object) — payload for write actions (e.g. `changed_data` for `save`).

Minimal example RQO:

```json
{
  "dd_api": "dd_core_api",
  "action": "start",
  "options": { "menu": true }
}
```

Multipart upload example (routed to the media ingest branch, not the JSON dispatcher):

```bash
curl -X POST \
  -H 'Cookie: dedalo_ts_session=<your session>' \
  -H 'X-Dedalo-Csrf-Token: <your csrf_token>' \
  -F "key_dir=image" \
  -F "file_to_upload=@/path/to/image.jpg" \
  https://your-host/api/v1/json
```

An upload does not pass the gates above: the ingest branch checks the session, maintenance mode and the token itself. A caller without a session gets `404 resource.not_found`, so the endpoint is not revealed. The token goes in the header or, when an intermediary strips it, in a `csrf_token` form field; a missing or wrong one is `auth.csrf_failed`. `key_dir` names the staging folder of the user the file waits in. The upload only stages the file: the answer's `file_data` is what [`tool_upload.process_uploaded_file`](../development/tools/reference/tool_upload.md) needs to attach it to a record.

## API classes and actions (from the action registry)

This index lists every `(dd_api, action)` pair registered in `src/core/api/dispatch.ts`, with the session and CSRF rule the dispatcher applies to it. An action that is not in the registry is not callable. The table is generated from the registry (`bun run docs:api-actions`); a gate fails when it differs, so do not edit it by hand. The notes after it describe each class.

<!-- BEGIN GENERATED — the action registry (src/core/api/dispatch.ts) · regenerate: bun run docs:api-actions -->

93 actions in 16 classes. **Session**: `required` refuses a caller without one (`auth.not_logged`); `optional` is the no-login set. **CSRF token**: when the dispatcher compares the token the client sends against the session's. An action that runs with no token check must still arrive as `application/json` — a cross-site page cannot send that without a preflight the server never grants.

| `dd_api` | `action` | Session | CSRF token |
|---|---|---|---|
| `dd_core_api` | `count` | required | checked |
| `dd_core_api` | `create` | required | checked |
| `dd_core_api` | `delete` | required | checked |
| `dd_core_api` | `duplicate` | required | checked |
| `dd_core_api` | `get_activity_metric` | required | checked |
| `dd_core_api` | `get_element_context` | required | checked |
| `dd_core_api` | `get_environment` | optional | never checked (exempt) |
| `dd_core_api` | `get_indexation_grid` | required | checked |
| `dd_core_api` | `get_ip_country` | required | checked |
| `dd_core_api` | `get_section_elements_context` | required | checked |
| `dd_core_api` | `get_section_terms` | required | checked |
| `dd_core_api` | `read` | required | checked |
| `dd_core_api` | `read_raw` | required | checked |
| `dd_core_api` | `relation_targets` | required | checked |
| `dd_core_api` | `save` | required | checked |
| `dd_core_api` | `start` | optional | never checked (exempt) |
| `dd_tools_api` | `tool_request` | required | checked |
| `dd_tools_api` | `user_tools` | required | checked |
| `dd_area_maintenance_api` | `get_widget_value` | required | checked |
| `dd_area_maintenance_api` | `lock_components_actions` | required | checked |
| `dd_area_maintenance_api` | `parse_simple_schema_changes_files` | required | checked |
| `dd_area_maintenance_api` | `widget_request` | required | checked |
| `dd_diffusion_api` | `cancel_process` | required | checked |
| `dd_diffusion_api` | `count_pending_deletions` | required | checked |
| `dd_diffusion_api` | `diffuse` | required | checked |
| `dd_diffusion_api` | `follow_queue` | required | checked |
| `dd_diffusion_api` | `get_diffusion_info` | required | checked |
| `dd_diffusion_api` | `get_engine_advisory` | required | checked |
| `dd_diffusion_api` | `get_process_status` | required | checked |
| `dd_diffusion_api` | `list_processes` | required | checked |
| `dd_diffusion_api` | `rebuild_media_index` | required | checked |
| `dd_diffusion_api` | `retry_pending_deletions` | required | checked |
| `dd_diffusion_api` | `sweep_published_langs` | required | checked |
| `dd_diffusion_api` | `validate` | required | checked |
| `dd_component_portal_api` | `delete_locator` | required | checked |
| `dd_component_input_text_api` | `check_hidden_duplicate` | required | checked |
| `dd_component_text_area_api` | `create_tm_note` | required | checked |
| `dd_component_text_area_api` | `delete_tag` | required | checked |
| `dd_component_text_area_api` | `get_tags_info` | required | checked |
| `dd_component_av_api` | `create_posterframe` | required | checked |
| `dd_component_av_api` | `delete_posterframe` | required | checked |
| `dd_component_av_api` | `download_fragment` | required | checked |
| `dd_component_av_api` | `get_media_streams` | required | checked |
| `dd_component_info` | `get_widget_data` | required | checked |
| `dd_component_3d_api` | `delete_posterframe` | required | checked |
| `dd_component_3d_api` | `move_file_to_dir` | required | checked |
| `dd_ts_api` | `add_child` | required | checked |
| `dd_ts_api` | `get_children_data` | required | checked |
| `dd_ts_api` | `get_node_data` | required | checked |
| `dd_ts_api` | `save_order` | required | checked |
| `dd_ts_api` | `update_parent_data` | required | checked |
| `dd_utils_api` | `change_lang` | optional | checked with a session; none without one |
| `dd_utils_api` | `confirm_password_reset` | optional | never checked (exempt) |
| `dd_utils_api` | `convert_search_object_to_sql_query` | required | checked |
| `dd_utils_api` | `delete_uploaded_file` | required | checked |
| `dd_utils_api` | `get_activity` | required | checked |
| `dd_utils_api` | `get_code_update_info` | optional | never checked (exempt) |
| `dd_utils_api` | `get_dedalo_files` | required | never checked (exempt) |
| `dd_utils_api` | `get_job_events` | required | checked |
| `dd_utils_api` | `get_lock_status` | required | checked |
| `dd_utils_api` | `get_login_context` | optional | never checked (exempt) |
| `dd_utils_api` | `get_ontology_update_info` | optional | never checked (exempt) |
| `dd_utils_api` | `get_process_status` | required | checked |
| `dd_utils_api` | `get_record_info` | required | checked |
| `dd_utils_api` | `get_record_jobs` | required | checked |
| `dd_utils_api` | `get_server_ready_status` | optional | never checked (exempt) |
| `dd_utils_api` | `get_system_info` | required | checked |
| `dd_utils_api` | `join_chunked_files_uploaded` | required | checked |
| `dd_utils_api` | `list_uploaded_files` | required | checked |
| `dd_utils_api` | `login` | optional | never checked (exempt) |
| `dd_utils_api` | `quit` | required | checked |
| `dd_utils_api` | `request_password_reset` | optional | never checked (exempt) |
| `dd_utils_api` | `stop_process` | required | checked |
| `dd_utils_api` | `update_lock_components_state` | required | checked |
| `dd_rag_api` | `ask` | required | checked |
| `dd_rag_api` | `characterize_object` | required | checked |
| `dd_rag_api` | `embed_groups` | required | checked |
| `dd_rag_api` | `get_agent_context` | required | checked |
| `dd_rag_api` | `retrieve` | required | checked |
| `dd_rag_api` | `search_by_text_image` | required | checked |
| `dd_rag_api` | `semantic_search` | required | checked |
| `dd_rag_api` | `similar_objects` | required | checked |
| `dd_rag_api` | `similar_to` | required | checked |
| `dd_identify_api` | `find_matches` | required | checked |
| `dd_identify_api` | `get_proposals` | required | checked |
| `dd_identify_api` | `identify_by_image` | required | checked |
| `dd_identify_api` | `resolve_type_link` | required | checked |
| `dd_external_api` | `search` | required | checked |
| `dd_mcp_api` | `agent_apply` | required | checked |
| `dd_mcp_api` | `agent_chat` | required | checked |
| `dd_mcp_api` | `agent_chat_stream` | required | checked |
| `dd_mcp_api` | `agent_models` | required | checked |
| `dd_mcp_api` | `mcp_proxy` | required | checked |

<!-- END GENERATED -->

### dd_core_api (section/record lifecycle and page context)

The page-globals, plain-vars and label payloads are not separate actions: they are served as one `environment` block by `get_environment` and by `start`.

Example — `start` (get the initial context):

```json
{ "dd_api": "dd_core_api", "action": "start", "options": { "menu": true } }
```

### dd_utils_api (utility and system operations)

> Note: file `upload` is not a JSON-dispatched action — multipart uploads are handled by the media ingest branch of the API path in `src/server.ts`. `join_chunked_files_uploaded` is the JSON RQO that reassembles a completed chunked upload.
>
> `get_server_ready_status`, `get_ontology_update_info` and `get_code_update_info` are the master-server surface used by remote installations to probe reachability and fetch an update manifest. They are session-free by design and fail closed unless the host is configured as an ontology or code server.

Example — `login` (JSON body):

```json
{ "dd_api": "dd_utils_api", "action": "login", "options": { "username": "admin", "auth": "secret" } }
```

### dd_tools_api (user tools)

For `tool_request`, the tool name is passed in `source.model` and the tool method in `source.action`; the per-tool action allowlist and dispatch live in `src/core/tools/dispatch.ts`:

```json
{ "dd_api": "dd_tools_api", "action": "tool_request", "source": { "model": "tool_time_machine", "action": "apply_value" }, "options": {} }
```

### dd_ts_api (thesaurus / hierarchical tree)

The tree actions are thin wrappers over `src/core/ts_object/ts_api.ts`, which owns permission gating and every refusal.

```json
{ "dd_api": "dd_ts_api", "action": "get_node_data", "source": { "section_tipo": "es1", "section_id": 13919 }, "options": {} }
```

### dd_area_maintenance_api (maintenance and admin)

The maintenance dashboard is a widget framework: each panel is one widget, executed through `widget_request` and loaded through `get_widget_value`. The widget registry and its per-widget action allowlists live in `src/core/area_maintenance/widgets/registry.ts`; the widget modules sit alongside it in `src/core/area_maintenance/widgets/`.

Counter administration is a method of the `counters_status` widget, reached through `widget_request` — not a top-level action.

### dd_diffusion_api (publication)

The full publication action set is served natively by the core dispatcher (jobs + spawned runner processes). See [The diffusion engine](../diffusion/native_engine.md#client-compatibility).

### dd_rag_api (semantic retrieval)

The handlers live in `src/ai/rag/api.ts`. Results are ACL-gated inside each handler (schema ACL + per-record projects filter). The retrieval actions accept an optional `group` (embed-group facet id); `embed_groups {section_tipo}` returns the section's facet ids — empty alike for a malformed tipo, a denied caller or a not-opted-in section (never an existence oracle).

### Component APIs

- `dd_component_portal_api` — portal component.
- `dd_component_input_text_api` — [input text](../core/components/component_input_text.md#unique): `check_hidden_duplicate` says whether a record the user cannot open already holds a `unique` value.
- `dd_component_text_area_api` — transcription tags of a [text area](../core/components/component_text_area.md): `get_tags_info` resolves a text's marks into the records they point at, `delete_tag` removes one tag's marks from every language of the text, and `create_tm_note` creates a Time Machine note bound to its row.
- `dd_component_av_api` — audio/video component.
- `dd_component_3d_api` — 3D component.
- `dd_component_info` — `get_widget_data`, the single-widget and async-widget compute channel of the [component_info](../core/components/component_info.md) framework. Read-time (non-async) widgets are computed during the section read instead, by the `component_info` emit hook.

Read-time tag data (not the actions above) is served through the section read pipeline (`src/core/section/media_features.ts`).

### Object identification and external records

- `dd_identify_api` — object identification (`src/core/identify/`): the records that share a seed's identifying features. Results are ACL-gated inside the engine.
- `dd_external_api` — a third-party catalogue searched through the engine (`src/external/`), so the request passes the engine's one outbound door. It is never callable without a session.

### Machine-to-machine classes

- `dd_mcp_api` — the in-process agent/MCP bridge. Every action fails closed unless the agent HTTP surface is explicitly enabled.

## RQO `source` object (common properties)

Callers typically send these `source` properties (`rqoSourceSchema`):

- `model` / `tipo` / `section_tipo` — ontology model identifiers.
- `section_id` — specific record id, an **integer** (negatives valid; `-1` is the root record). A numeric string still coerces at the boundary, deprecated and counted. External-service remote ids (`001338683`, `Q42`) and synthetic tokens (`search_1`) are not addresses and travel verbatim.
- `mode` — `list`, `edit`, `search`, `tm`, and so on.
- `lang` — language code.
- `action` — a sub-action discriminator used by some methods (e.g. `read` → `get_data`, `resolve_data`, `get_relation_list`).
- `view` — custom view name.

Example `source` snippet:

```json
"source": {
  "model": "section",
  "section_tipo": "numisdata3",
  "mode": "list",
  "section_id": 2
}
```

## Response envelope

Every JSON body is one of exactly two shapes, discriminated by the boolean `ok`:

```json
{ "ok": true,  "request_id": "…", "data": { "context": [ ], "data": [ ] },
  "notices": [ ], "csrf_token": "…" }

{ "ok": false, "request_id": "…",
  "error": { "code": "section.bad_locators", "category": "caller",
             "message": "Invalid or empty locators",
             "label_key": "error_section_bad_locators",
             "retryable": false, "details": { } } }
```

- **`request_id`** is top level on success and on failure. It is the join key to
  the access log line for the same request, which also carries `error_code` and
  `error_category` when the outcome was a failure.
- **`data`** is the payload — for a read, the `{context, data}` unit described in
  [dd_object](dd_object.md). A handler never puts payload anywhere else.
- **`error.code`** is a member of a CLOSED set. Codes are written
  `<domain>.<condition>` (`auth.not_logged`, `perm.denied`,
  `request.invalid_rqo`, `external.timeout`, `internal.unexpected`) and every
  one of them is declared, with its category, status, label and retry semantics,
  in the registry — `src/core/errors/registry.ts`. Branch on the code; never on
  the message.
- **`error.message`** is registry-owned English for logs and command-line use. It
  never interpolates caller data. What a browser renders is **`error.label_key`**,
  a key of the UI label catalogs, so a failure is translated like everything else.
- **`error.details`** carries a small, per-code set of declared scalar values
  (a service name, a rejected path list, a count). Record coordinates and the
  underlying exception are server-side only; `error.debug` appears only when the
  installation is running with API error debugging switched on.
- **`notices`** is the non-fatal channel on a SUCCESSFUL response:
  `{code, label_key, retryable, details?}`. A degraded external source, a
  truncated value or a partial result is reported here — the request succeeded,
  something about the answer is worth saying.
- **Extension keys** may sit at top level beside the envelope keys when the
  client reads them by name (`total`, `job_id`, `pid`, `environment`,
  `source_status`, and the maintenance widgets' `msg` / `errors`, …). They can
  never override an envelope key, and one name is refused outright: `result`
  (the retired mirror of `data`, see below).
- **`csrf_token`** is appended by the dispatcher, for an authenticated session,
  to every successful response and to the `auth.csrf_failed` refusal, so the
  client can repeat a request whose token was out of date. No other failure
  carries it.

### The HTTP status is part of the answer

`ok: false` always means a non-2xx status, and the status is derived from the
error code's category:

| category | status | what the caller should do |
|---|---|---|
| `caller` | 400 | fix the request |
| `auth` | 401 | authenticate (or re-authenticate), then retry |
| `permission` | 403 | nothing — retrying changes nothing |
| `not_found` | 404 | the resource does not exist (one shape for every miss) |
| `conflict` | 409 | re-read the state, then decide |
| `limit` | 429 | wait for `Retry-After`, then retry |
| `unavailable` | 503 | a dependency is down; retry later |
| `internal` | 500 | report it — the request was well-formed |

`limit` and `unavailable` failures may carry a `Retry-After` header. Read the
BODY on any status: a non-2xx response is still a well-formed envelope, and it is
where the reason lives.

### There is no other shape

The envelope above is the whole answer. The previous shape's three keys —
`result` (the payload, or `false` on a failure), `msg` and `errors` — were
mirrored beside `ok` / `data` / `error` for one day (2026-08-15) while the last
browser reader of them was rewritten; the mirror was removed on 2026-08-16 and a
body carrying a top-level `result` now fails the envelope schema. Read `ok`,
`data` and `error`; a `msg` or `errors` at top level is a handler's own
extension key (a maintenance widget's report, a tool's per-item detail), never
the error channel.

## Where to look in the code

- API dispatcher + action registry: `src/core/api/dispatch.ts`
- HTTP routing / entry point: `src/server.ts`
- RQO DTO (Zod schema): `src/core/concepts/rqo.ts`
- SQO DTO + boundary sanitizer: `src/core/concepts/sqo.ts` (`sanitizeClientSqo`)
- Auth + sessions: `src/core/security/` (`auth.ts`, `session_store.ts`, `permissions.ts`)
- Response envelope + the one converter: `src/core/errors/` (`registry.ts`, `convert.ts`, `schema.ts`); the handler result type stays in `src/core/api/response.ts`

## Class reference

- **[dd_core_api](classes/dd_core_api.md)** — core operations (start, read, create, save, delete, count, context).
- **[dd_utils_api](classes/dd_utils_api.md)** — system and utility helpers (login, system info, change_lang).
- **[dd_tools_api](classes/dd_tools_api.md)** — user tools and `tool_request`.
- **[dd_ts_api](classes/dd_ts_api.md)** — thesaurus and tree helpers.
- **[dd_area_maintenance_api](classes/dd_area_maintenance_api.md)** — maintenance and admin endpoints.
- **[dd_diffusion_api](classes/dd_diffusion_api.md)** — publication / diffusion process control.
- **[dd_rag_api](classes/dd_rag_api.md)** — semantic retrieval (RAG) and image similarity.
- **[dd_identify_api](classes/dd_identify_api.md)** — object identification: matches for a seed record, identification by photograph, value proposals, Type promotion.
- **[dd_external_api](classes/dd_external_api.md)** — search a third-party catalogue through the external-services door (one of the engine's four outbound doors).
- **[dd_component_portal_api](classes/dd_component_portal_api.md)** — portal component helpers.
- **[dd_component_input_text_api](classes/dd_component_input_text_api.md)** — the `unique` warning for a record the user cannot open.
- **[dd_component_text_area_api](classes/dd_component_text_area_api.md)** — transcription tags: resolve them, delete one.
- **[dd_component_av_api](classes/dd_component_av_api.md)** — audio/video helpers.
- **[dd_component_3d_api](classes/dd_component_3d_api.md)** — 3D component helpers.
- **[dd_component_info](classes/dd_component_info.md)** — component info widget data.
- **[dd_mcp_api](classes/dd_mcp_api.md)** — the in-process assistant / MCP bridge (fails closed unless the agent HTTP surface is enabled).
- **[dispatch](classes/dispatch.md)** — the request router: `dispatchRqo` plus the action registry.
