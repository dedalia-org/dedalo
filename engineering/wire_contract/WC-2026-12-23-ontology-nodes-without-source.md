# WC-2026-12-23-ontology-nodes-without-source — a tld with nodes and no source record is named, never wiped

- **Date:** 2026-12-23 (RC deep audit, second freeze — lane D: RDA-611).
- Code: `src/core/ontology/ontology_state.ts` (header, NODES WITHOUT A SOURCE; `sourcelessNodeCount`,
  `noSourceRefusal`), `scripts/ontology_recover.ts`, `tools/tool_ontology_parser/js`.

An archive restore into an installation without the archived tld writes its definitions and no source
record. The ontology reconcile read every one of them as `orphaned`; its apply, the rebuild phase of
`ontology_recover` and Rebuild in the ontology parser tool deleted them all and reported a repair.

## Shape before → after

| Site | Before | After |
|---|---|---|
| `tool_ontology_parser.inspect` state (`OntologyState`) | N `orphaned` drift items | additive `sourcelessNodes: N`, no `orphaned` item; `inSync` stays `false` (the panel says "N without a source record") |
| reconcile `ontology` | drift N, apply deletes them and counts N applied | drift 0, apply leaves them; additive `detail.sourceless: {tld: N}` |
| Rebuild of such a tld | ok, every node deleted | refused: `ok: false`, one error naming the tld, `noSource: true`, nothing written |
| activation of its registry record | re-derived (wiped) | its `<tld>0` root re-planted only |

`localontology` is exempt (its records are never nodes), and the tld teardown still removes such a tld.
A tld with at least one source record behaves as before.

Gate: `archive_restore_projection_native` P6.
