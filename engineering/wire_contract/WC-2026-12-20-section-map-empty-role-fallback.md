# WC-2026-12-20-section-map-empty-role-fallback — a section_map role declared empty (`null`, `''`, `[]`) falls back along the scope chain

- **Date:** 2026-12-20 (code-quality program, P3-9).
- Code: `src/core/ontology/section_map.ts` (`getSectionMapValue` → `resolveSectionMapValue`, `namesSectionMapValue`).
- Departs from: PHP `section_map::resolve_key_scope` (`property_exists` — a scope that DECLARES the key stops the chain, whatever its value), which the previous TS mirrored.

## Shape before → after

| A section_map … | Before | After |
|---|---|---|
| declares the requested role with `null` / `''` (e.g. `thesaurus: {term: null}`, `main: {term: 'xx1'}`) | `null` / `''` — the chain stopped at the declared key | the next scope's value (`xx1`) — main → thesaurus → relation_list (SCOPE_FALLBACK) |
| declares it as `[]` | `[]` returned as-is | falls back like `null` |
| declares it `false` (e.g. `thesaurus.is_indexable: false`) | `false` | unchanged — `false` is a value |
| declares no scope node, or the node is no object | the chain walked on | unchanged |

Consumers whose served output changes for such an ontology: the thesaurus tree payload (`ts_object.ts` term / role tipos), section_map-resolved ddo_map paths (`request_config/explicit.ts`), the component_info grid widget, object identification (`dd_identify_api.ts` main term) and the diffusion resolver (`thesaurus.model`).

## Reason

An empty value declares nothing a consumer can use: returning it hid the term / role the next scope DOES declare, so the tree and the lists showed no label for a role the map supports.

## Gates

`test/unit/section_map_fallback.test.ts` — the `namesSectionMapValue` table (undefined / null / '' / [] are no value; `false` and `0` are) and the resolve cases (null / '' / [] in the requested scope fall back; a fallback scope's null is skipped; `false` passes; a non-object node is skipped; all empty → null).

**Fixture interaction (DEC-14b):** no frozen ORACLE fixture carries a section_map role declared empty; no re-harvest.

## Addendum 2026-12-23 — the separator comes from the scope that gave the term (RDA-282)

The term labels walked the scope chain with their own copy, which did not skip an empty `term` and read
`fields_separator` from the requested scope. Both now use `winningSectionMapScope`: the scope whose `term` names
something supplies the separator too. Gate: `term_resolver_model_flat_native`.

## Addendum 2026-12-24 — the browser's copy (RDA-1327)

`client/dedalo/core/common/js/section_map.js` (the graph view's provisional labels) kept the old rule: a role
declared `null` or `[]` stopped its walk. It now follows this entry, and `section_map_fallback.test.ts` runs its
table against both copies.
