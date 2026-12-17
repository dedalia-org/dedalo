# WC-2026-12-11-request-weight-budget — every API request is bounded by its weight before validation and before work

- **Date:** 2026-12-11 (RC delta re-audit Phase C, workstream C3 — owner ruling E2; RCY-021, RCY-001).
- Code: `src/core/api/request_budget.ts` (`assertRequestStructure`, `RequestBudget`,
  `runWithRequestBudget`, `chargeRequestBudget`, `memoizedInRequest`); the parse door in
  `src/server.ts`; the array bounds in `src/core/concepts/{rqo,sqo,ddo,scalar_bounds}.ts`;
  catalog keys `SERVER_REQUEST_{MAX_NODES,MAX_DEPTH,MAX_ARRAY,MAX_STRING_BYTES,WORK_UNITS}`
  (`src/config/catalog/server.ts`). Error code `request.budget_exceeded` (registry + labels).
- Related: WC-2026-12-05-api-json-body-cap (the BYTE cap this extends), WC-2026-09-05-preauth-intake-bounds
  (the scalar bounds), WC-2026-12-06-emission-budget (the response item budget).

## Shape before

The parse door bounded a body's BYTES and then validated whatever those bytes held. No wire array
declared a maximum and the SQO node ceiling ran AFTER validation, so one 8 MiB body of 4M numbers
under `sqo.filter.$and` cost ~6.4 s and gigabytes of memory before it was refused with
`request.invalid_rqo`. Top-level keys a handler read (`lang`, `locators`, `scope`,
`mcp_session_id`) rode through `.passthrough()` undeclared, with no bound at all.

## Shape after

1. Before validation the parsed body is walked once and refused with
   `request.budget_exceeded` (HTTP 400, `details: {bound, limit}`, `bound` ∈
   `nodes|depth|array|string_bytes`) past: 10 000 values, depth 64, 2 000 items in one list (or
   members in one object), 4 MiB of text (values and keys, UTF-8). The text of an `options` key
   that declares its own budget (`options.image`, `options.images`, `options.history` —
   `OPTIONS_KEY_BUDGETS`) is that budget's, not this one's. The walk applies to the WHOLE body,
   `data` included.
2. Every array reachable from `rqoSchema` declares a maximum: `SCALAR_BOUNDS.listEntries` (2048)
   for sections, `$and`/`$or` children, `filter_by_locators`, `locators`, `get_ddo_map.columns`;
   `pathSteps` (32) for a path; `sqoClauses` (256) for `select`/`order`. Past one:
   `request.invalid_rqo`. (The structural `SERVER_REQUEST_MAX_ARRAY` default, 2000, is the
   tighter of the two out of the box.) The semantic clamps downstream are unchanged
   (`filter_by_locators` is still cut to 1000 with a log line, a term batch to 1000).
3. Declared top-level keys: `locators` (array ≤ 2048), `scope` (identifier), `lang` (`lg-` + 2–8
   lowercase letters; anything else → `request.invalid_rqo`), `mcp_session_id` (label);
   `show|search|choose.get_ddo_map` (`{model, columns ≤ 2048}` or a boolean/null).
4. One work budget per request (1 000 000 units, ALS-carried, opened by the parse door around
   dispatch). Fan-out sites charge it BEFORE the work; past it `request.budget_exceeded` with
   `bound: 'work'`. Nothing partial is served or written.

## Keys a client can no longer send (effectively)

A body past any bound above; a non-code top-level `lang`; an array past its declared maximum.
The vendored client's largest requests are far inside every bound.

## Gates

`test/unit/request_budget_native.test.ts` — shipped defaults; each structural bound refuses
named and admits at the bound; the options carve-out; the walk's cost is O(limit) (1M and 4M
elements alike); THE REAL DOOR: an 8 MiB authenticated body of 4M numbers under `$and`,
`select`, `filter_by_locators`, `data.changed_data` and `source.properties` → `budget_exceeded`
under 1.5 s / 512 MiB RSS (HEAD before: 6.4 s for `$and`); the work budget accumulates, refuses
past it, is per-request under concurrency, memo per request. `test/unit/rqo_scalar_bound_tripwire.test.ts`
— every ZodArray reachable from `rqoSchema` declares a maximum (floor > 10, positive control); no
source reads an undeclared top-level rqo key through a cast (positive control). Mutants
(measured): walk removed from server.ts → door leg red; `.max` dropped from `select` → census red;
an undeclared cast read planted in dd_core_api → census red.

## Addendum 2026-12-11 (same day) — payload bags, untyped session/process keys, detached work, charging sites

Review of b3a148626a. The first cut charged `data` and every `options` value against the
structural bounds and so refused the engine's own client (a profile's permission matrix, a large
`save_order`, a long transcription); declared `mcp_session_id` as a string (a stale MCP client's
`null` became `request.invalid_rqo` instead of `mcp.session_invalid`); left detached jobs inside
the submitting request's budget; looked options budgets up through `Object.prototype`
(`options.constructor` escaped the text bound); and shipped the work budget with no charging
site. Corrected contract (supersedes points 1, 3 and 4 above where they differ):

1. The walk bounds the STRUCTURE the schema types. The two opaque PAYLOAD bags — `data` (a save's
   values) and the values of `options` (each api class's own parameters) — are checked for depth
   only, their size bounded by the body byte cap and the options budgets (own keys only). Charged
   even there: the `options` key count and key names, and the length of `data.changed_data`.
3. `mcp_session_id`, `process_id`, `update_rate` are declared WITHOUT a type: their handler
   answers a wrong type with its own contract (`mcp.session_invalid`, the terminal SSE chunk),
   unchanged from before the budget.
4. A background job the request submits (`runDetachedFromTransaction`) leaves the budget and the
   request memo; so does the post-COMMIT obligation drain (observer propagation of a write that
   already committed is never refused by the budget). The charging sites (derived census:
   request_budget_native leg 6): every save door (one unit per change + one per item of an array
   value), the temporal literal id mint (one per item), a `get_ddo_map` directive (target
   sections × distinct columns), every fresh ddo build of a client ddo_map (one), a parent's
   configured-target build (1000, memoized per request), a search root key (its mains) and a
   relation leaf (locators × keyed sections — WC-2026-12-11-search-bounds-and-identity). Past it
   `request.budget_exceeded` with `bound: 'work'`, before the work: nothing partial is served, and
   nothing is written before COMMIT.
5. A client ddo_map entry repeated VERBATIM (a byte-identical object) is collapsed to its first
   copy before any work; copies that differ in anything stay distinct entries, judged and charged
   per fresh build as before. A `get_ddo_map` directive's merged ddo names its DISTINCT sections —
   one section stays a string (it was an array repeating the section once per repeated column).
6. The graph view's term read (`build_graph_data.js` `fetch_section_terms`) sends its locators in
   batches of the server's `MAX_TERM_LOCATORS` (1000): sent whole, a graph past 1000 nodes was
   half-labelled, and past the array bound not labelled at all.

Code (added): `runOutsideRequestBudget`, `memoizedForOwner` (request_budget.ts); `db/postgres.ts`
(detach door, commit-action drain); `concepts/scalar_bounds.ts` `declaredOptionsBudget`; the
charging sites above. Gates (added): `request_budget_native` — the payload bags; the engine's
largest bodies pass (~12 000-entry permission matrix, 5 000-child save_order, 5 MiB text); options
budgets are own keys; a null `mcp_session_id` / numeric `process_id` through the real door answer
their handler's contract; detached work and the commit drain leave the budget; a dead session's
refused body is `auth.not_logged`; the WORK bound through the real door; each charging site
refuses at its charge (outcome) and the derived site census. `request_fanout_linear_native` — the
charging sites are linear (N vs 4N) and charged. `client_section_terms_batch` — the graph term
read is batched. `rqo_scalar_bound_tripwire` — undeclared top-level reads in every spelling; the
untyped keys are an enumerated, reasoned list.

### Point 7 (review of b9c039b073) — a ddo_map parent is judged as its own ddo is

The configured targets of a client ddo_map parent (what an undeclared grandchild is judged at,
RCX-016) are built only for a parent its OWN ddo verdict admits: validation, consolidation and
the read grant on every section it names. A direct child (`parent` = `'self'`, the requested
source tipo or the element tipo) is judged at the read section. A NESTED parent is judged at its
own parent's targets, resolved the same way. The targets are then built at each section the
parent was admitted at. Before this point, a nested parent was first judged at the read section
(a legal parent was refused and its children dropped). Then it was not judged at all, so one
portal hop got round the refusal. A parent chain that loops resolves nothing: its grandchildren
are dropped as unjudgeable. Wire: a grandchild under a nested parent the caller cannot read at
its real section is dropped (`no read grant`). One under a readable nested parent is judged at
that parent's targets at its own section, not at the read section's.
Gates: `request_fanout_linear_native` RCY-003 legs (nested undeclared / declared, the three
direct-child spellings, built at its own section, loop). The `search.root_key` charge has its own
outcome leg (memo: 50 leaves cost one key; a budget under the mains refuses before any grant
read). `request_budget_native` 5e: the memo census is per call site, covers the method doors, and
has a planted control. `rqo_scalar_bound_tripwire`: untyped keys are found by behaviour (probe
set), not by wrapper spelling.

### Addendum 2026-12-13 (C2, Wave A hand-off) — every request entry is budgeted

The budget was opened by ONE door (server.ts `handleRequest`, around the parse). Every other entry
ran its fan-out unbudgeted, because a charge outside a budget is a no-op: an in-process
`dispatchRqo`, and every stdio MCP tool call (no HTTP door in front of it). Now `dispatchRqo`
opens a budget when none is open, and keeps the HTTP door's budget when one is. The stdio MCP
`runToolCall` opens one budget per tool call. Wire: a stdio MCP tool call whose fan-out passes
`SERVER_REQUEST_WORK_UNITS` answers `request.budget_exceeded` (`bound: 'work'`) before the work,
as the HTTP door already did; nothing changes for the web client. Gate:
`request_budget_every_entry_native` (dispatch without an outer budget is charged; inside the door's
budget the door's budget is charged, never replaced; an MCP tool call is charged).

### Addendum 2026-12-13 (C4, Wave A hand-off RCY-012) — a save batch is charged by its weight

The save doors charged one unit per change (`chargeChangedData`), but the change loop of
`saveComponentData` rebuilds or scans the whole item array per change (the lang-slice clone, an
insert's append copy, the relation insert door's dedup scan): Σ items, quadratic in the batch.
Every change AFTER THE FIRST now charges the array it rewrites (`save_component.change_weight`), so
the super-linear part is bounded by `SERVER_REQUEST_WORK_UNITS`: a batch past it answers
`request.budget_exceeded` (`bound: 'work'`) from inside the save transaction — nothing written. A
single-change save (the client's shape, every server-built bulk door's) charges nothing more. The
relation echo's chip merge (`mergeRelationChips`) is linear (a key Set). Gate:
`save_change_weight_native`.

### Addendum 2026-12-17 (Z8, RCZ-141) — a tree node's children probe is charged

Every tree node a tree read builds (`get_children_data`, `get_node_data`, the `dd_ts_api` tree
search — all through `buildNodeData`) probes its `link_children` element's children once, for the
"show children" arrow and the ND button. That probe now charges `ceil(children / 64)` work units
(`ts_object.link_children`) BEFORE it reads. Wire: a tree read whose nodes' children pass
`SERVER_REQUEST_WORK_UNITS`, alone or with the request's other charging sites, answers
`request.budget_exceeded` (`bound: 'work'`) before the work, where it answered `ok: true`
unbounded. Under the shipped default this is unreachable by an ordinary tree; an install that lowers
the key reaches it. Gate: `ts_node_children_affordance_bound_native`; the charging-site census
(`request_budget_native` leg 6) declares the site.
