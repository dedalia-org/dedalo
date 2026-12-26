# WC-2026-11-30-ancestor-index-every-parent — the ancestor index holds every ancestor

- **Date:** 2026-11-30 (RC deep audit, RCX-043).
- **Decision:** DEC-12 (gated: `test/unit/ancestor_index_every_parent_native.test.ts` — a
  polyhierarchy term, a 25-deep chain, a cycle; each index compared with `getParentsRecursive`).
- **Shape before (TS):** `dd_info.ts` `getParentChainLocators`, the walk behind
  `relation_search[tipo]` of a `component_autocomplete_hi`, followed only the FIRST parent of
  each term and stopped after 20 hops, silently. A record filed under a term with two broader
  terms matched a search on the first line only; a rank above hop 20 matched nothing.
- **Shape after (TS):** every parent of every ancestor, breadth-first (nearest generation
  first), each ancestor once, a cycle ending its branch, no depth ceiling. Parents still read
  through each section's section_map parent component; ids canonical as before.
- **Response shape:** unchanged. Stored `relation_search` of a polyhierarchy or deep target gains
  the missing ancestors on the next save of the field; broader-term search and its negation
  answer for them.
- **Gate reconciliation:** no frozen fixture holds a multi-parent or >20-deep target; no fixture
  change.

## Addendum 2026-12-01 (W5 checkpoint review #1) — the chain is int, a non-convertible parent is not indexed

- **Shape after:** `getParentChainLocators` emits `{section_tipo, section_id: number}` only
  (`ChainAddress`, narrowed — no `number | string` union). A stored parent locator whose
  section_id converts to no safe integer (`canonicalizeStoredSectionId` would keep it verbatim)
  addresses no matrix record and has no ancestors to walk: it is NOT emitted, so it no longer
  lands in `relation_search[tipo]`. A target id that converts to no integer has no ancestors.
- **Before:** such a parent was emitted verbatim (a string `section_id`) into the ancestor index.
- **Gate:** `ancestor_index_every_parent_native` N (parents 301, '302', 'abc' → index [301, 302],
  every id a JSON number; red before). `section_id_int_tripwire` ceiling for dd_info.ts drained
  4 → 1 by the narrowing (the earlier 4 → 2 was a type alias, not a narrowing).

## Addendum 2026-12-23 (RDA-233) — the walk of one value is one batch

The index of a relation value is unchanged, order included. Its ancestors are read per section and
generation (each record once, charged to the request budget), no longer one query per target and per
ancestor: unlinking one item of a 1,000-item portal ran at least 999 queries under the record's row lock.
The removal doors derive the index only for a `component_autocomplete_hi` node and drop the stored key of any
other model (WC-2026-09-30-record-write-obligation-ledger, addendum 2026-12-23, which reverses its decision 2). Gate:
`ancestor_index_every_parent_native` B. The single-target `getParentChainLocators` is gone: its one
production caller asks `parentChainsOf`.
