# WC-2026-12-28-rdf-relation-list-service-filter — a relation_list ddo narrows its records with a filter stored in the publication services (`service_filter`)

- **Date:** 2026-12-28.
- **Decision:** owner, TODO-118 (approved plan): fit the ddo keys v7 already has, add no second
  dialect. Closes the open question of `WC-2026-11-13-rdf-relation-list-config`: numisdata1311 and
  numisdata1314 DO carry the PHP dd1010 shape.
- Code: `src/diffusion/plan/compile.ts` (`hopNarrowingOf`),
  `src/diffusion/plan/service_filter_compile.ts`, `src/diffusion/plan/types.ts` (`ServiceFilterRef`), `src/diffusion/resolve/service_filter.ts`,
  `src/diffusion/resolve/resolver.ts` (`relationListLocators`).

## Shape before (PHP)

`class.diffusion_rdf.php`: a relation_list ddo carried `config {section_tipo: 'dd1010',
component_tipo, title, id, process_fn: 'filter_locators', result: {ddo_map}}`. The stored filter was
searched over the linking records with `limit: 1`, and `result.ddo_map` was resolved on the hit.

## Shape before (TS)

A compile error of the RDF element.

## Shape after

The same intent, in ddo keys:

| PHP `config` | v7 |
|---|---|
| `component_tipo`, `title`, `id` | `service_filter: {component_tipo, title, id}` on the ddo |
| `filter_section`, `filter_component` (v6 arguments) | `section_filter`, `component_filter` on the ddo |
| the implicit `limit: 1` | `data_slice: {offset: 0, length: 1}` (lowest `section_id`) |
| `result.ddo_map` | ordinary ddos whose `parent` is the relation_list ddo |

- The filter is read from the dd1010 record of (`DEDALO_ENTITY_ID`, the element's `service_type`),
  stored as `{<title>: [{id, filter}]}`. It passes the client-filter sanitizer.
- No entry of that title and id: no filter, as PHP.
- An entry that cannot be applied: the property publishes empty and the run report names it. It is
  never read as "no filter".
- Refused at compile: `service_filter` on another model, outside an RDF element, with other keys, or
  over a component that is not a component_json. The PHP `config` keys stay refused; the message now
  names the ddo keys to use.

## Deliberate divergence

`data_slice` runs before the publication check, as in its other uses. When the first matching record
is unpublished, nothing is linked; PHP linked it.

## Gate reconciliation

No frozen fixture holds an RDF document. Gate: `test/unit/diffusion_rdf_graph_native.test.ts`.
