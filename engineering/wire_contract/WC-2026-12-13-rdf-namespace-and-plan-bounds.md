# WC-2026-12-13-rdf-namespace-and-plan-bounds — attributes have their own reader budget; namespaces and the import plan are bounded

- **Date:** 2026-12-13 (RC deep delta re-audit RCY-050 / RCX-083, RCY-052, RCY-054; lane C10).
- **Decision:** REMEDIATION §0 — bound by weight before materializing (Bun ignores Worker
  `resourceLimits`); class-level fixes, every site of the pattern.
- **Why:**
  - RCY-050 / RCX-083: `parseXml` counted elements and text runs, not attributes — one start tag
    of N `xmlns:p="…"` declarations was one node — and `rdf_graph.ts` shortened every IRI by a
    linear scan of every declared namespace: N namespaces × M IRIs from one document.
  - RCY-052: a `ddo_map` property with N distinct resources planned N intermediates with no bound
    (the term claims count identifiers only); the plan re-read the predicate's whole object list
    per intermediate child, and the executor re-read the growing link list and every candidate's
    path per intermediate (N² record reads) and copied its whole run state per operation.
  - RCY-054: the membership prune rebuilt a growing array per operation (`[...list, tipo]`).
- **Shape before:** unbounded namespace count; attributes free; no plan bound.
- **Shape after:**
  1. The reader charges every attribute, before storing it, against its OWN budget
     `XML_MAX_ATTRIBUTES` (200 000; `parseRdfGraph` scales it to
     `max(XML_MAX_ATTRIBUTES, 4 × maxTriples)`); one more is refused `tool.rdf_graph_too_large`,
     `coordinates.bound` `attributes` (new log-only value). The element + text budget is
     UNCHANGED (`XML_MAX_NODES` 200 000, `max(XML_MAX_NODES, 4 × maxTriples)`): no document may
     build more elements or text than before.
  2. A document may declare at most `DEDALO_RDF_GRAPH_MAX_NAMESPACES` (16 384) distinct prefixes
     (a re-declared prefix is not a new one); one more → `tool.rdf_graph_too_large`, bound
     `namespaces` (new log-only value), `details.limit`.
  3. `prefix:local` shortening is an indexed longest-prefix lookup (sorted namespaces, prefix
     chain, binary lifting) — same answers as the scan (first-declared prefix of a namespace
     wins; document map, then caller map, then defaults).
  4. The plan is bounded where it is built: weight (1 per op + 1 per value item + 1 per KiB of
     value text) ≤ `DEDALO_RDF_PLAN_MAX_WEIGHT` (16 384), intermediates ≤ `DEDALO_RDF_PLAN_MAX_INTERMEDIATES`
     (256); past either the IRI is refused `tool.rdf_graph_too_large`, bound `plan_weight` /
     `intermediates` (new log-only values), `details.limit` — while planning, again after the
     linked terms' plans are appended (`rdf_import_run.ts`), and by the executor for a plan
     handed to it directly (the IRI fails, nothing written, no `dd800`).
  5. The executor reads each record row once per IRI (forgotten on every write into it, the
     locked fill read stays fresh) and rolls a savepoint back from an undo journal; the request
     is charged per linked lookup (`tool_import_rdf.linked_lookup`) and per executed op
     (`tool_import_rdf.execute_ops`).
- **Compatibility:** a tightening only. A document carrying more than 200 000 attributes (4 per
  statement at the graph's triple bound) is now refused where it parsed before; every other
  bound is unchanged or new. The RCX-081 'wide' document (50 001 descriptions) still refuses
  `triples`.
- **Residue (OPEN):** the intermediates' LINK writes are still one append save per intermediate,
  so the caller component's TM pair grows per write (bounded by the intermediates ceiling, ~N²/2
  locators per IRI). Batching them into one write needs a save-door append that reports a
  per-item insert verdict (`save_component.ts` / `relations/save.ts`).
- **Gate reconciliation:** `test/unit/rdf_graph_namespace_bound_native.test.ts` (attributes
  charged, namespace cap, indexed shorten linear + differential vs the retired scan),
  `test/unit/rdf_import_bounds_native.test.ts` (plan bounds, plan reads once, prune linear,
  executor refusal + O(N) record reads), and the same accumulator in tool_import_files' static
  membership check (`import_files_members.ts` `bySection`, a client-sent ddo_map):
  `test/unit/import_files_members_linear_native.test.ts`. No parity fixture carries these documents → no fixture
  change.
