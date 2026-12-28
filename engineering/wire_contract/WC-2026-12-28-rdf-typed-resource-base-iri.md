# WC-2026-12-28-rdf-typed-resource-base-iri — a typed resource of an RDF document is its base IRI alone

- **Date:** 2026-12-28.
- **Decision:** owner, TODO-118 (comparison of `nomisma_rdf` with v6). Amends the subject rule of
  `WC-2026-11-12-rdf-graph-interpretation`.
- Code: `src/diffusion/resolve/rdf_graph.ts` (`subjectIri`).

## Shape before (TS)

An `owl:ObjectProperty` of type `entity_publication_uri` with no `var_uri` published base IRI +
section_id: `<void:inDataset rdf:about="http://nomisma.org/id/mib98223">`, an address that does not
exist, and one per linked record in the same document.

## Shape after (= v6)

The base IRI alone: `http://nomisma.org/id/mib`, once per document. With a `var_uri` component, base
+ value, as before. Classes and `get_portal` resources keep the section_id.

## Gate reconciliation

No frozen fixture holds an RDF document. Gate: the pinned document of
`test/unit/diffusion_rdf_graph_native.test.ts`. A published file or column is corrected by publishing
the record again.
