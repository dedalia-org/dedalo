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

## Addendum (2026-12-13, C4) — the Residue CLOSED: one write per relation field per IRI

- **Class:** a batch appender saving one item at a time into ONE relation field inside one unit
  of work — every save writes the field's whole growing array (the row, its bulk pair BEFORE +
  after, the WAL of both): N appends = O(N²) bytes in one transaction.
- **Shape after:** the save door gains a write-free verdict door, `judgeRelationAppend(request,
  existing)` (`src/core/section/record/save_component.ts`): the save's own merge + insert law
  AND the record-write chokepoint's refusals it can answer ahead (the target pre-lock to COMMIT +
  `relation.target_deleted`; a covered observer slot), one verdict per incoming item (`added` /
  `duplicate` / `dropped`; a refusal throws the save's typed error), judged against the RAW locked
  key + the items already accepted; runs inside the caller's transaction. Scope
  `isJudgeableRelationAppend`: a plain relation append — never a parent link (its cycle check
  reads ancestors from the database), a covered slot, an alias, a single choice, a literal, a
  dataframe caller (`request.invalid_data`); the importer stages only judgeable `lg-nolan` links
  and saves the rest item by item, as before. Every `appendImport` save reports `SaveResult.appendVerdicts` (internal,
  never on the wire). The RDF executor judges each relation append where its op runs (under the
  op's savepoint), stages the accepted items (journaled; every read of the field sees them) and
  writes each staged field ONCE after the ops (`flushStaged`); a final verdict other than `added`
  is a fault (the IRI rolls back). Time Machine: ONE bulk pair per field per IRI (was one per
  link); the history panel shows one entry for the import's links into a field.
- **Gates:** `test/unit/rdf_import_bounds_native.test.ts` T (N intermediates and N
  find_or_create → link: 2 history rows per field, 4N links < 6× the bytes — op by op it was
  16×; a self-link dropped at its op and a link to a DELETED record refused at its op — skips, the
  IRI commits), `test/unit/save_append_import_native.test.ts` (judge write-free and equal to the
  save's `appendVerdicts`; the scope, each exclusion proven what it stands for; literal refused),
  `rdf_import_execute_native` "the FIRST writing op refused" (its refused writer is now a
  single-choice save, which still mints at its op — the forgetMint path stays gated). Mutants red:
  staging off (rows 24, bytes 15 561 → 250 353), stage unjudged items, judge bypassed (seven
  per-op refusal legs), verdicts ignored, deleted-target check off, each scope exclusion off
  (parent, covered, alias, single choice), forgetMint off.
- **Residue in this importer (bounded):** fields outside the door's scope are still appended item
  by item — a parent-link field, and a term's own IRI appended into a record found by an
  EQUIVALENT (`bindMatch`, a component_iri: ≤ `RDF_MAX_LINKED_LOOKUPS` 128 terms per IRI).
- **Siblings, NOT fixed here (reported):** same-transaction dataframe frame saves — one slot save
  per item, each writing the main's whole frame lane (`import_csv_execute.ts` `writeFramesAppend`,
  `writeLabelFrames`; `import_execute.ts` `writeFieldLabelFrames`): batching needs a slot save
  carrying several `id_key` callers. Cross-transaction appenders, where each step commits a real
  state (CSV rows repeating one `section_id` in append mode, one transaction per row;
  `tool_import_files` N files into one caller portal; agent change-plan append ops, ≤ 64).
- **Wire:** no fixture change (no parity fixture carries an RDF import).

