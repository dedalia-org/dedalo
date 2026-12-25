# WC-2026-12-23-export-one-header-one-value-items-apart — a relation column has one header, exports each value once, and keeps its links and media apart

- **Date:** 2026-12-23 (RC deep audit s3, lane D: RDA-697, RDA-698, RDA-740).
- Amends: WC-2026-11-09-export-relation-display (header), WC-2026-11-13-export-media-cell-type
  (item join), WC-2026-12-13-export-record-tally (duplicates by value, not only by ddo).
- Code: `src/diffusion/export/join_atoms.ts` (`joinColumnAtoms`),
  `src/diffusion/export/atoms.ts` (`leafLabelSegments`), `src/diffusion/export/grid.ts`
  (`createAtomOwnership`), `tools/tool_export/server/preview.ts` (`previewCell`).

## Shape before → after

| Site | Before | After |
|---|---|---|
| `value` / `grid_value` cell of type `img`, `av`, `iri` | items below the first relation level joined with the FIELDS glue (`, `) or a declared separator: every reader splits items on ` \| `, so several became one broken link or image | items always joined with ` \| `, at every depth, whatever separator is declared. Text cells unchanged |
| preview of such a cell over the character limit | links cut mid-address; a first item over the limit gave an empty cell | cut between items; a first item over the limit is cut with `…` |
| `value` column header of a relation leaf | the related field's label came from the first record's own atoms: a run whose first record is empty named the relation only | the header comes from the export plan: the same whatever the records hold. A leaf that fans out into no field (declared dataframe step, compact portal, inverse and info leaves) shows its declared path |
| `grid_value`, a relation picked together with one of its own fields | both walked to the same values and minted the same column: `a \| a` | an atom belongs to the FIRST ddo that reaches it; the same values, order and columns as the relation alone |

**Addendum 2026-12-24 (RDA-1468).** The cell text is unchanged; its two readers (`cells.ts`
`iriItems` / `iriHref`, `flat_table.js` `iri_items` / `iri_href`) no longer assume `, ` inside an
`iri` item. The link is the item's leading http(s) run, up to the first space or `|`, less one
`,`, `;` or `:` at its end. A piece after a link that does not begin as an address belongs to
that link's title. Before, a declared ` — ` made `<url> — <title>` the address, and a title holding
` | ` was cut in two.

**Addendum 2026-12-24, second (RDA-1468).** Additive: the `col` line of an `iri` column carries
`fields_separator`, the glue its items hold between address and title (`declaredIriGlue` in the
`value` format, the atom's own in `grid_value`; `, ` when none is declared). No other column carries
it. Both readers end the address there; a line without it (a spool written before) is read as in the
addendum above. A glue an address may hold itself (`-`, `,`, `/`) ends the address at its last
occurrence before the title's first space. The limits left, all with such a glue, because the cell
does not tell address from title: a title of ONE word, or whose first word is followed by ` | `, stays
in the link; so does the start of a first word that holds the glue itself (`Re-edition of…`).

## Gates

`tool_export_cells_native` (RDA-1468), `tool_export_value_relation_native` ("the col line says the glue").
`tool_export_native` ("a link column two relations deep…", "a relation column has one header…"),
`tool_export_breakdown_native` ("a relation and one of its own fields export each value once"),
`tool_export_job_native` ("a preview cell is bounded in characters"). Each red with its fix undone.

## Fixture interaction

None: no frozen fixture carries a two-relation link column, an empty first record or a doubled ddo.
