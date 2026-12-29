# WC-2026-12-28-rdf-literal-joins-component-values — an RDF literal publishes every value of a component

- **Date:** 2026-12-28.
- **Decision:** owner, TODO-118 (comparison of `nomisma_rdf` with v6). Amends divergence 3 of
  `WC-2026-11-12-rdf-graph-interpretation`.
- Code: `src/diffusion/resolve/rdf_graph.ts` (`textEntriesOf`).

## Shape before (TS)

Each value of a component was a text of its own. A `text_format` or an empty-test formula took the
first and lost the rest (`MIB, Turiazu, 109/01a`); with neither, they were joined by `, `.

## Shape after (= v6)

The values of ONE component in one record and language are one text, joined by ` | `, trimmed, empty
ones left out: `MIB, Turiazu | Turiasu, 109/01a`. Values of different records, components or
languages stay apart: a template takes the first record, the default joins them by `, `.

Divergence from v6: it read only the first value of `component_text_area` and `component_number`;
here every component follows the same rule, so no stored value is lost.

## Gate reconciliation

No frozen fixture holds an RDF document. Gate: `test/unit/diffusion_rdf_graph_native.test.ts`
(the pinned document and the value cases). A published file or column is corrected by
publishing the record again.
