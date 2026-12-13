# WC-2026-12-05-client-config-door — an rqo `source.properties` is judged against the ontology before any request_config builder reads it

- **Date:** 2026-12-05 (RC deep audit G1 — RCX-013, 014, 017, 119, 121; owner ruling D1
  2026-11-30 with the narrowing addition; lane W1).
- **Decision:** D1. Closes `src/core/relations/request_config/from_rqo.ts` READ GRANT's promise
  ("a client-asserted map or sqo must never widen what the actor can read",
  `WC-2026-11-04-stage1-authorized-sqo-scrub`) at the seam it did not cover: the
  `source.properties` override (PHP `set_properties`, `dd_core_api` read :2305-2308).
- Code: `src/core/relations/request_config/client_config.ts` (`resolveClientConfig`, the
  branded `JudgedConfig`), `client_config_candidates.ts` (the server-derivable bases);
  consumed by `own_config.ts`, `relations/element_node.ts`, `resolve/structure_context.ts`,
  `section/read.ts` (every seam that fed a builder from `source.properties`).

## Shape before

`source.properties` (any JSON object, `rqo.ts` `properties: z.record(…, z.unknown())`)
REPLACED the element's ontology properties as the config feed of the section read (columns,
list page size / order, context) and of component get_data (node, context). Its show map was
treated as the element's OWN config (raised to read, RCX-013); its sqo carried any
`fixed_filter` (`component_data` walks across linked records, `hierarchy_terms` subtree
walks — RCX-014 / RCX-121), any `filter_by_list` (a whole target section's datalist —
RCX-017), ontology-only section sources (`hierarchy_types` fills a process cache,
`field_value` scans records — RCX-119) and an unclamped page size. The client sent the
instance's CONTEXT ECHO (`self.properties` = `context.properties`) on every read.

## Shape after

The door builds the effective properties FROM A SERVER-DERIVABLE BASE — the element's own
alias-merged ontology properties, or a `tool_config.<tool>.ddo_map` entry's `properties`
that names the element (ontology bag or dd996 / dd1324 override) for a tool the principal
holds. From the client it takes only:

| client key | rule |
|---|---|
| `view`, `mode`, `css`, `show_interface`, `data_limit`, `children_view`, `fields_separator`, `records_separator`, `with_value`, `label`, `default_view` | presentation — applied |
| `tool_config` | server-owned — the base's stands, the client's is discarded |
| `source.columns_map` | presentation — applied |
| `source.request_config[n].sqo.limit` / `.offset`, `show.sqo_config.limit` / `.offset` | pagination — applied, clamped at `CLIENT_MAX_LIMIT` |
| `…show / search / choose.ddo_map` | a SUBSET of the base item's ddos, each matched by tipo + parent + section_tipo, in the client's order (column order); per-ddo `view`, `width`, `label`, `info`, `column_id`, `in_mosaic`, `hover`, separators applied; any other per-ddo key (`mode`, `limit`, …) must echo the base |
| `…sqo.section_tipo` | NARROWING only: client grammar (strings, `{source:'self'}`, `{source:'section'}`), a subset of the base item's targets; each narrowed section judged by section read grant (dropped when unreadable; none left = refused) |
| any other key, at any depth (`fixed_filter`, `filter_by_list`, `hierarchy_types`, an added config item, a moved ddo target, …) | must equal the base, else refused |

Refusal: HTTP 400, envelope v2 `ok:false`, `error.code` **`request.config_override_refused`**
(new code, category `caller`, disclosure `operator`, not retryable), `details.key` = the
offending key path (`source.request_config[0].sqo.filter_by_list`). Never a silent strip.

The CLIENT no longer echoes the context: `create_source` sends `source.properties` only when
the instance was created with DECLARED properties (`declared_properties` — a tool ddo_map
entry via `tool_common.js` load_ddo_map, `tool_cataloging`'s section, an area / widget built
with properties). Properties taken FROM A SERVED CONTEXT are never declared:
`common.js` `declared_properties_of` returns null when the instance options carry
`properties_from_context: true`, which `page.js` instantiate_page_element sets for a page
element (its `properties` is the server's context echo). The echo must not be sent: it is
the EMITTED properties (e.g. `state_of_component.*.msg` resolved to text, the post-emission
stamps), not the ontology base, so the door refuses it — and it declares nothing the server
does not derive itself.

Unchanged: the area's `source.properties.hierarchy_types` typology narrowing
(`area/read.ts` `readDeclaredHierarchyTypeIds`) — already narrow-only and ACL-judged per
hierarchy (AREA_SPEC §5.5); the area read does not feed a request_config builder from it.

### Base selection and per-item narrowing (review of 7b9d7e6849, 2026-12-06)

- Bases are tried BEST MATCH FIRST: those whose data keys (presentation and server-owned keys
  stripped) equal the client's, then the rest in order (own, then held tools' entries). A tool
  entry that differs from the own config only by presentation keys is therefore judged as
  ITSELF for its holder; for a principal not holding the tool it is no candidate at all.
- `sqo.section_tipo` narrowing is judged per config item: item n may narrow only to item
  n's configured targets, never to the union of all items' targets. When the built items
  do not line up one-to-one with the declared ones, no item may narrow.

## Keys a client can no longer send

Any data-selecting key in `source.properties` that differs from a server-derivable base:
`source.request_config[*].sqo.fixed_filter` / `filter_by_list` / ontology-only section
sources / added sections, added or retargeted ddos, extra config items, and any other
non-presentation key. The vendored client sends none of them after the `declared_properties`
change (audited: `common.js` / `component_common.js` / `area_common.js` / `widget_common.js`
`create_source`, `tool_common.js` load_ddo_map, `tool_cataloging.js` load_section, `page.js`).

## Gates

`test/unit/client_config_door_native.test.ts` — every data-selecting key × {own grant,
cross-grant, cross-project} → refused (public-list superset included); narrowing subset ×
the same principals → scoped / dropped / refused by grant; echo, presentation, column
order, pagination clamp accepted; end to end: the RCX-013 get_data exploit and the RCX-017
section-read `filter_by_list` exploit refused, a presentation-only read served. Mutant
(door mints the client object): 51 of 62 legs red. By construction: the builders' override
parameter is the branded `JudgedConfig` — `tsc --noEmit` refuses a raw `source.properties`.
Held tool: the same tool-declared layout served to the holder, refused to a principal
without the tool (mutant: held filter off → 7 red); best-match base selection (mutant: no
ordering → red); per-item narrowing (mutant: union of item targets → red).
`client/dedalo/test/client/js/test_create_source_declared_properties.js` — create_source
sends declared properties only, never the context echo, per instance family; a page element
sends none; the echo itself is refused by the real server.
`test/unit/section_read_properties_override_native.test.ts` — a tool entry's declared layout
is honoured; the same layout with no declaring entry is refused.

## Addendum 2026-12-13 — narrowing judged before resolution; `source.properties` ceiling (RCY-027)

A client `sqo.section_tipo` of plain strings was never size-checked (the 64-entry client cap
covered source objects only) and was RESOLVED before the subset check: each unknown tipo cost a
dd_ontology SELECT, a warn and a cached null, ~760k of them in one 8 MiB body. Now the base is
resolved first and the client's own names are judged against it with no lookup:

- more names than the base holds → `request.config_override_refused`;
- any plain name (or `{source:'section'}` value) the base does not hold → refused. **Wire:** an
  unknown tipo inside a narrowing (`[T1, unknown]`) was silently dropped and the rest served; it
  is now refused like any other non-subset.
- `source.properties` serialized ceiling `SOURCE_PROPERTIES_BYTES` (256 KiB, 4× the largest
  shipped ontology node) at the RQO schema → `request.invalid` above it.

Gate: `client_config_door_native` RCY-027 legs (unknown beside configured / 5,000 unknown:
refused with zero resolver lookups; configured tipo ×5,000 refused, ×2 narrows; oversize
properties fail `rqoSchema`). Mutants: name check off, count cap off, ceiling off, resolve-first
order — each red.

## Addendum 2026-12-13 (2) — `self` outside the name cap (review fold, RCY-027)

`self` counted toward "no more names than the base": `['self', T1]` over a base `[T1]` (owner
T1) was refused. Now `self` rides outside the count, at most once; every other name (repeats
included) still counts. Gate `client_config_door_native` RCY-027 (+ a `{source:'section',
value:[T1, unknown]}` leg: refused, 0 lookups). Mutants red: self counted; section-source names
dropped.
