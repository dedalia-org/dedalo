# WC-2026-12-06-rdf-reader-and-term-bounds — the RDF/XML reader is bounded; a refused document leaves no subjects; an over-claimed term is refused before any search

- **Date:** 2026-12-06 (RC deep audit RCX-081, RCX-234; lane W11).
- **Why:**
  - RCX-081: `get_rdf_data` pushed `parseRdfXml(text).subjects` into `result.rdf` BEFORE the bounded
    graph parse, and `parseXml` itself had no bound: 20 MiB of `<a/>` = 5.2M nodes, ~1 GB per
    parse, 3 IRIs ≈ 3 GB RSS, the subjects kept on the wire even after the graph refused the
    document.
  - RCX-234: a fetched term's equivalents (remote content) were ALL searched, 32 per search, with
    no per-term bound in the lookup (the executor's `RDF_MAX_TERM_IDENTIFIERS` refused such a term
    only at execute time, after the run had searched them all): ~10^5 searches from one request.
- **Shape before:** unbounded reader; subjects pushed first; `matchTerm` searched every equivalent.
- **Shape after:**
  1. `parseXml(text, bounds?)` counts what it builds — elements + text runs ≤ `XML_MAX_NODES`
     (200 000), element nesting ≤ `XML_MAX_DEPTH` (256) — and throws `tool.rdf_graph_too_large`
     (`coordinates.bound` `nodes` | `depth`, new log-only values) before the tree exists.
     `parseRdfGraph` passes bounds scaled ABOVE its own (`max(256, maxDepth+2)`,
     `max(200 000, 4 × maxTriples)`) — sized for statement-dense documents; nodes that make no
     triple still count (see the addendum: the reader may refuse what the graph would accept).
  2. `prepareUri` runs the bounded graph parse FIRST; `result.rdf` gets the subjects only when it
     succeeded. A refused IRI = one `errors[]` entry and nothing in `rdf`.
  3. `matchTerm` (run and executor alike) refuses a term naming more than
     `RDF_MAX_TERM_IDENTIFIERS` (128) identifiers (own + equivalents + http/https twins) BEFORE any
     search — a `conflict` ("The linked term '<iri>' names more than 128 identifiers … — not
     matched, not created"): never a false "none". Per term at most 1 + ⌈128/32⌉ searches; per IRI
     bounded by `RDF_MAX_LINKED_LOOKUPS` + `RDF_MAX_LINKED_FETCHES` × that.
- **Compatibility:** the previous "EVERY equivalent is searched, however many" contract is now
  "every equivalent inside the per-term bound" (test re-based to 33 equivalents = 3 searches).
- **Residue:** the executor still repeats `matchTerm` under the IRI's claim (bounded now, not
  moved outside the transaction); no deadline check between a term's ≤5 searches.
- **Gates:** `test/unit/rdf_xml.test.ts` (node bound at/over, text runs counted, depth at/over,
  `parseRdfXml` bounded), `test/unit/tool_import_rdf.test.ts` (RCX-081: reader-bound and
  graph-bound documents → `tool.rdf_graph_too_large`, `rdf` empty; readable control lists
  subjects. RCX-234: 128 identifiers searched + found, 130 refused even with a holder, own
  identifier held still refused). Mutants red: node bound off, depth bound off, push before graph,
  over-claim check off.

## Addendum 2026-12-06 (review fold of dc98f3b3ac)

- **Claim corrected (item 1):** the entry said "a document the graph accepts is never cut by the
  reader". False: an XML literal's body (`rdf:parseType="Literal"`), empty node elements and
  content after the top element are reader nodes but no triples, so such a document can be refused
  with bound `nodes` although the graph alone would accept it. That refusal is DELIBERATE (fail
  closed, `caller` 400) and now gated, not promised away; the `rdf_xml.ts` header says the same and
  names `RDF_GRAPH_MAX_TRIPLES` / `RDF_GRAPH_MAX_DEPTH` instead of copying their values.
- **Gates:** `rdf_graph.test.ts` 'bounds and hostile input' — a one-triple literal of
  `XML_MAX_NODES + 1` elements is refused `nodes` (the accepted refusal, pinned); the scaled reader
  bounds: `{maxDepth: XML_MAX_DEPTH + 20}` parses a document nested past `XML_MAX_DEPTH`,
  `{maxTriples: XML_MAX_NODES}` parses a document of more than `XML_MAX_NODES` nodes (red when
  `parseRdfGraph` stops passing scaled bounds). `tool_import_rdf.test.ts` RCX-081 leg asserts WHICH
  bound fired (debug coordinates: `nodes` for the flat document, `triples` for the wide one) —
  red with the reader bound off.
