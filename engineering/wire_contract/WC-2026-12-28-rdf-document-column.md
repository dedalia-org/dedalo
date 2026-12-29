# WC-2026-12-28-rdf-document-column — a column publishes the record's RDF document (`parser_global::rdf_document`)

- **Date:** 2026-12-28.
- **Decision:** owner, TODO-118 (approved plan).
- Code: `src/diffusion/plan/embedded_rdf.ts`, `src/diffusion/resolve/rdf_column.ts`,
  `src/diffusion/resolve/resolver.ts` (`rdfColumnValue`), `src/diffusion/parsers/registry.ts`,
  `src/diffusion/parsers/option_rules.ts`.

## Shape before (v6)

`process_dato: "diffusion_sql::generate_rdf"` with the RDF element in its arguments: the column held
the record's RDF/XML.

## Shape before (TS)

No equivalent. The columns were migrated to an empty `ddo_map` and published NULL.

## Shape after

`process: {parser: [{fn: 'parser_global::rdf_document', options: {diffusion_element_tipo}}]}`.

- The value is the document the RDF element writes to its own file: same builder, same serialiser,
  same bytes. It is language-neutral: every language row holds it.
- The element is looked up in the diffusion domain by its tipo, else by the alias that resolves to
  it. Several aliases: compile error.
- It is the field's only source: a second parser step, a `ddo_map` or an `output_format` other than
  `string` is a compile error. The node's relations are ignored.
- The RDF class applies its own publication gate; a record it does not publish leaves the column empty.
- Links inside the document go as deep as `DEDALO_DIFFUSION_RESOLVE_LEVELS`, whatever levels the
  run was given: a shallow run must not replace the document with a smaller one.

| Case | Result |
|---|---|
| element not in the domain | column empty, degradation `rdf_element_not_in_domain` |
| element does not compile, is not RDF, or has no class for the section | compile error |
| no IRI for the record itself (no base IRI in dd1010, empty `var_uri`) | row published, column empty, reported |
| a property fails (a failed read, or no base IRI for that property) | row held back, the previous one stays |
| a bound of the data (link ceilings) | document published without it, reported |

## Gate reconciliation

No frozen fixture holds the column. Gate: `test/unit/diffusion_rdf_column_native.test.ts`.
