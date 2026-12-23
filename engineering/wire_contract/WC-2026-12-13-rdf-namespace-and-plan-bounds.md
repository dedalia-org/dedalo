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


## Addendum (2026-12-14, C4) — owner ruling "collapse per field per run": parent links judged; frames batched

- **Parent links (the residue above, CLOSED):** `judgeRelationAppend(request, existing, pending?)`
  now judges a `component_relation_parent` append too — the parent-link rule the save asks
  (grant + render check, `relation.insert_refused` off_target / `perm.denied`) and the
  chokepoint's cycle check (`tree.cycle`, `assertParentLinksAcyclic`) over the database PLUS
  `pending`: the parent links the appender staged into OTHER fields and has not written
  (`PendingParentItems`, `src/core/relations/parent.ts`; the walk reads them as stored). Each
  accepted link is judged against every link accepted before it, so the graph the final saves
  leave is acyclic and so is every prefix of it: no flush meets a cycle the judge did not.
  `isJudgeableRelationAppend` no longer excludes parent links. The RDF executor passes its staged
  fields (`stagedParentItems`). A link that would close a loop with a link staged earlier in the
  IRI is now a skip at its op (`tree.cycle`); judged against the database alone it passed its op
  and the flush failed the whole IRI.
- **Siblings, same-transaction frames (CLOSED):** `SaveRequest.frameBatch` (internal, never on the
  wire): ONE dataframe slot save carrying N frames (one `set_data` change per `id_key` of one
  main), each item judged exactly as its own save (`applyFrameBatch`: the same value gates,
  membership, item merge, append verdicts, duplicate-id law) and written once. Callers:
  `import_csv_execute.ts` `writeFramesAppend` / `writeLabelFrames`, `import_execute.ts`
  `writeFieldLabelFrames` (MARC21 / Zotero). Time Machine: one bulk pair per slot per row/record.
- **Still open (cross-transaction, owner ruling given, durability question pending):** CSV rows
  repeating one `section_id`, `tool_import_files` N files into one portal, agent change-plan
  appends; and the term's own IRI appended by `bindMatch` (a literal — outside the door).
- **Gates:** `rdf_import_bounds_native` T (N parent links: 2 history rows, 4N < 6× the bytes; a
  loop with a staged link → skip `tree.cycle`, IRI commits), `parent_link_rule_doors_native` L
  (the verdict door asks the rule: foreign → perm.denied, no-tree → off_target, writer → added,
  nothing written), `save_append_import_native` (scope: a parent link is judgeable),
  `save_frame_batch_native` E1–E3/S1–S3/C. Mutants red: pending dropped, judge call dropped,
  overlay ignored by the walk, parent re-excluded, rule dropped from the judge; frame batch
  per-item again (S1/S2/S3), first frame only, write skipped, refusal swallowed.
- **Wire:** no fixture change.

## Addendum 2026-12-14 (C4, later the same day) — IRI appends judged and staged

- **Closed:** the term's own IRI appended by `bindMatch`, and every IRI a `set` op appends.
  `judgeIriAppend(request, existing)` (`save_component.ts`) — the door's twin for the one literal
  an appender repeats into one field, a `component_iri` append (every other literal the RDF
  executor writes only into an EMPTY slice, once): the save's value gates, lane and merge (dedup
  by IRI), write-free. Scope `isJudgeableIriAppend(section, tipo)`: a component_iri on its data
  tipo, not a covered slot (§3k), not an image_id stem/bucket sibling (§3i) — the other key rules
  name fixed keys an iri never is (§3g, §3l, §3m). The executor stages judgeable lg-nolan IRI
  appends and flushes each field once, as the links (baseline: the raw key of the model's column).
- **Still open:** the cross-transaction appenders only (CSV rows repeating one `section_id`,
  `tool_import_files` N files into one portal, agent change-plan appends).
- **Gates:** `rdf_import_bounds_native` T (N iri sets: 2 rows, 4N < 6× the bytes),
  `save_append_import_native` IRI door (write-free, equal to the save's verdicts; a scope leg per
  exclusion). Mutants red: IRI staging off, IRI judge bypassed, covered exclusion off, image_id
  exclusion off, model check off.
- **Wire:** no fixture change.

## Addendum 2026-12-14 (C4) — owner ruling: the cross-transaction appenders stay common saves

- **Ruling (owner, verbatim):** "the TM must be for component with the combination; section_tipo,
  section_id and component_tipo at any case, it can be saved in the same way than a common save,
  because is a save into the component, the process must use the save because sometimes the data
  must be checked, completed (as adding type to imported the locators without it or any other
  thing)."
- **Shape:** every write is a normal component save through the save door (checks and completion
  run — e.g. a missing locator `type`), its Time Machine row keyed by section_tipo + section_id +
  component_tipo. Nothing is held past a step's commit: no journal, no replay, no raw write.
  Collapsing applies ONLY where several items already land in one save inside one unit of work,
  and always through the same door (the RDF staged fields, the frame batch, above).
- **Left as common per-step saves (measured, lane DB, history bytes of the one field):** CSV rows
  repeating one `section_id` in append mode, one transaction per row — 12 rows 24 rows/15 705 B,
  48 rows 96 rows/252 657 B (4N → 16.1×); agent change-plan `dedalo_portal_link` ops into one
  portal, one save per op — 16 ops 16 rows/14 852 B, 64 ops (the plan cap) 64 rows/228 260 B
  (4N → 15.4×); `tool_import_files` N files into one caller portal (`add_new_element` per file,
  committed per file) — the same per-step single-locator shape, not measured end to end (media
  ingest). Quadratic in N by construction; deliberately not bounded by a new mechanism.
- **Docs:** tool_import_dedalo_csv (repeated ids), tool_import_files (portal link per file),
  assistant privacy_and_security (write mode).
- **Wire:** no fixture change.

## Addendum 2026-12-14 (C4, review fold) — an immediate parent-key write sees the staged links

- **Hole (adversarial review of 2a343a8ee2):** "no flush meets a cycle the judge missed" held only
  while every parent-key write of the IRI was staged. A write saved at its op that writes a parent
  key — a `component_relation_children` link (children_write sets each child's parent key), or a
  parent link through an alias (out of the judge's scope) — ran the chokepoint's cycle check
  against the database alone: a loop with a staged broader link passed its op and the final flush
  failed the whole IRI (`tree.cycle`).
- **Fix:** `flushParentsBeforeTreeWrite` (rdf_import_execute.ts): before such a write, every staged
  parent field is written (`flushField`) and taken off the stage, journaled — a refused op's
  savepoint takes the writes back and the journal restores the stage. The loop is then the save's
  own refusal at its op (a skip). `judgeRelationAppend`'s `pending` is now REQUIRED (`null` only
  for an appender that stages no parent link).
- **Gates:** `rdf_import_bounds_native` T — a children write closing a loop with a staged link →
  skip `tree.cycle`, IRI commits; a children write closing none → the flushed links are not
  re-saved at the end (2 history rows). Mutants red: flush before the tree write off, unstage off,
  children model off the trigger set.

## Addendum 2026-12-23 (RDA-592, RDA-593, RDA-594) — one long base or language tag costs its length once

- **Class:** a value the document states once and the reader copied or re-read per statement.
  Relative addresses under a long base are resolved without rebuilding the base each time, and a
  language tag is held and folded once per document.
- **Shape after:** a base (`xml:base`) whose scheme is not a web one, and that the platform resolver
  therefore has to re-read for every address, may be at most 4096 characters — the harvesting door's
  `MAX_URL_LENGTH`, the longest address the import can fetch at all. Longer refuses the IRI:
  `tool.rdf_graph_too_large`, bound `base` (new log-only value), `details.limit`. Web bases are not
  limited.
- **Gate reconciliation:** `rdf_graph.test.ts` ("one long value costs its length once"). No fixture
  change.
