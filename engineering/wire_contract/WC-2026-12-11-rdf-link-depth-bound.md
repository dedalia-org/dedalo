# WC-2026-12-11-rdf-link-depth-bound — rdf link inlining stops at the configured levels

- **Date:** 2026-12-11 (RC deep audit RCY-247 / RCX-057; lane C6-RESOLVE).
- Code: `src/diffusion/resolve/rdf_graph.ts` (`buildLinks`, `RdfGraphEnv.maxLinkDepth`,
  `linkSkipCeiling`, `documentRecordCeiling` — once constants, keys since the 2026-12-13 addendum), `src/diffusion/resolve/resolver.ts`
  (`rdfGraphEnvOf`: `maxLinkDepth = maxLevels`).

## Shape before (PHP / previous TS)

`DEDALO_DIFFUSION_RESOLVE_LEVELS` (the run's `levels`) capped only how many records ONE `rdf` link
inlines (breadth). A linked record's own links were inlined again, with no depth bound: a self or
cyclic link class (person → related persons, term → related term) inlined the whole connected
component into every primary document — the per-document dedup stopped infinite recursion, not
the cost (O(records × component) loads per run, uncancellable inside a batch). A skipped locator
(other section, unreadable, unpublishable, missing) extended the cap without limit.

## Shape after (TS)

- Depth: the published record is hop 0; records are inlined up to hop `levels` — the record at
  that hop publishes its own triples, its links are not followed (the row path's frontier stops at
  the same level). Breadth unchanged (`levels` items per link).
- One link examines at most `levels + 1000` locators; one document inlines at most 10 000
  records. Reaching either is a loud property error naming the link (the run report says the
  document is incomplete), never a silent cut.
- Documents whose link chains are no deeper than `levels`: byte-identical.

## Reason

A publication run must cost what its configuration says; `levels` is the operator's bound on how
far a publication reaches, and it now bounds the rdf path as it bounds the row path.

## Gate reconciliation

`test/unit/diffusion_rdf_link_depth.test.ts` (200-record self-linked chain: subjects = depth+1,
loads = depth; cycle; skip ceiling charged before the loads; document ceiling) — each bound red
under its own mutant. `diffusion_rdf_graph_native` link legs unchanged (their chains are within
levels). No parity fixture; no re-harvest.

## Addendum 2026-12-11 — cancel between records (RCY-247, runner half)

A run's cancel request is now also asked between the records of a batch
(`ResolveOptions.shouldStop`, throttled to one probe per
`STOP_PROBE_INTERVAL_MS` = 1 s). A yes throws `diffusion.cancelled` out of the
resolver; the runner ends the job `cancelled` with the same pinned msg and
result as the between-batch cancel, the batch in flight discarded (nothing of
it written or removed, the cursor at the last committed batch). Before, a batch
whose records each cost minutes ran to its end before the cancel was seen.
Gates: `diffusion_resolver` (in-batch stop, pass-through, throttle) and
`diffusion_runner_native` (cancel before the first batch now ends through
this path) — each red against its mutant.

## Addendum 2026-12-11 (review-diff) — a bound reached is a cut: the document lands

"The run report says the document is incomplete" now holds end to end: the same-day field-failure
hold-back (WC-2026-12-11-diffusion-field-failure-holds-record) had swallowed the bound — the record
was held back on every run. A bound reached (and a linked record with no subject IRI) is a
`cut`: the bounded document is published and the cut named in the run report. Gate:
`diffusion_rdf_link_depth` "rdf document outcome".

## Addendum 2026-12-11 (review-diff round 2) — only a missing subject is a cut

The link builder labelled EVERY throw while building a linked record a `cut`, so a transient
failure (a timeout reading the publication services, a database error) published a smaller
document. Only the bounds and a linked record with no subject IRI (`RdfSubjectError`) are cuts;
any other throw is a failure and holds the record back (the previous document stays). Gate:
`diffusion_rdf_link_depth` "rdf document outcome" — subject-less link → published; a linked
record whose base read throws → held back. Mutants: no cut for the subject error / every throw a
cut → each red.

## Addendum 2026-12-11 (review-diff round 3) — a missing base is a definition error

`RdfSubjectError` now carries its `source`: `record` (the linked record's own var_uri data is
empty — a cut, the document lands) or `definition` (no base IRI titled as the linked class's
subject in the publication services dd1010 — the definition must be corrected). Only `record` is
a cut; a linked class with no base holds the document back (the previous one stays) instead of
publishing it without those links on every run. Gate: `diffusion_rdf_link_depth` "a linked class
with NO dd1010 base is a definition error, not a cut". Mutant: every subject error a cut → red.

## Addendum 2026-12-13 — the two ceilings are operator keys

The ceilings were code constants (`RDF_LINK_SKIP_CEILING` 1000, `RDF_DOCUMENT_RECORD_CEILING`
10 000), so an install whose real linked groups exceed them could not raise them (E2: numbers are
config keys). They are now `DEDALO_DIFFUSION_RDF_LINK_SKIP_CEILING` and
`DEDALO_DIFFUSION_RDF_DOCUMENT_RECORD_CEILING` (catalog `diffusion.ts`, `clamp.min` 1, the same
defaults — wire unchanged on an install that sets neither), read into
`config.diffusion.rdfLinkSkipCeiling` / `rdfDocumentRecordCeiling` and carried by `rdfGraphEnvOf`
as `RdfGraphEnv.linkSkipCeiling` / `documentRecordCeiling`; the constants are deleted (the catalog
holds the one default). Gate: `diffusion_rdf_link_depth` — the bounds driven at small env values,
and a CHILD process with both keys set proves key → config → `rdfGraphEnvOf`.

## Addendum 2026-12-17 — Phase C re-audit (Z6: RCZ-068, RCZ-298)

- **The minimal hop decides (RCZ-068).** The per-document dedup (`BuildState.built`) carried no
  hop: the walk is depth-first, so a record first reached on a deep path was locked at that hop and
  its links within `levels` of the published record were silently left out (diamond graphs; which
  records landed depended on locator order). `built` now maps each class subject to the SMALLEST
  hop it was built at; a record reached again at a smaller hop is re-expanded from there (re-emitted
  triples are idempotent; a repeated property error is reported once). The promise above holds as
  written: records are inlined up to hop `levels` from the published record, whatever the order.
- **The production wiring is pinned (RCZ-298).** `rdfGraphEnvOf` binds `maxLinkDepth` and
  `maxLinkItems` to the run's `maxLevels`; a gate now reads both.
- Gates: `diffusion_rdf_link_depth` "RCZ-068 a DIAMOND" (mutant: hop-less dedup → red),
  "RCZ-298 the PRODUCTION env" (mutant: `maxLinkDepth: Number.MAX_SAFE_INTEGER` → red).
- Wire: an rdf document over a diamond-shaped link graph may now hold MORE records (those within
  `levels` hops that a deeper first visit used to lock out). Documents whose link graph is a tree:
  byte-identical.
