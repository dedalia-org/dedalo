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
