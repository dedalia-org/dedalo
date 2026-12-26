# WC-2026-12-23-ai-egress-hop-targets — the egress gate classifies every section a search path reaches (RDA-104)

**Adopted:** 2026-12-23 · **Area:** the assistant's record-content tools on an external model

## Shape before (TS)

The gate classified the sections a call NAMED. The engine joins a path step to every configured target of
its link field, so a path naming the public target of a two-target portal tested values inside the
restricted one, and the matching public records went to the external model.

## Shape after (TS)

`src/ai/agent/egress.ts` adds the sections each hop reaches, from the join's own function
(`hop_scope.ts` hopCandidateSections), hop by hop, in the typed filter, `raw_sqo` filters, sort paths and
`referenced_by` sources (a list of source sections is read too). One restricted section refuses the call
(`mcp.egress_restricted`, unchanged). A path that cannot be classified refuses it too. A call that reaches
only public sections is unchanged.

## Gates

`agent_egress_gate` RDA-104 (six call shapes and a two-hop chain: refused for the unnamed restricted
sibling, admitted when all are public, not refused for a section the path does not reach).

**Fixture interaction (DEC-14b):** none.

## Addendum 2026-12-24 — computed fields, and results that do not name their source (RDA-1073, RDA-903, RDA-1716)

**Before.** The gate classified hops only: `not_empty` / `empty` on a relation index (or the children)
asked about records of a restricted section and was admitted. A result was judged by its `section_tipo`
keys alone, so these left for an external model: a term printed by a computed widget (`component_info`),
the records of a `component_inverse` (named in `from_section_tipo`), and the label of a select whose
display field declares no section.

**After** (`src/ai/agent/egress_sections.ts`). A call is also judged by the sections every computed field
it names is read from, whatever the path length and whether the field is given by tipo or label; an index
with no configured target asks every section, and the children ask every section of the tree's table that
has the same parent field (the search does not read the children field's own target). A result is also judged by every key ending in
`section_tipo`, by the sections in a `descriptors` grid's column ids, and, for a value that arrives as bare
text (a select's label, any other widget), by every section its configuration can read, or by all of them when it
names none. That last rule
over-refuses: the wire does not say which one it was. The refusal is unchanged (`mcp.egress_restricted`).

Gates: `agent_egress_gate` RDA-1073 (seven call shapes, an index of every section, the children) and RDA-903/1716 (seven
hosts read through the real tool), `agent_loop` RDA-923.

## Addendum 2026-12-25 — an empty `path` is no path (RDF-17)

**Before.** A rule with `field` and `path: []` was judged by its empty path alone, so the field was not
read and the call was admitted; the search ignores an empty path and asks the field. **After.** The gate
reads the field whenever the path is absent or empty, as the search does. Gate: `agent_egress_gate`
RDA-1073 (`empty path beside the field`).
