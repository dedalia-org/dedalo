# WC-2026-12-23-relation-index-one-question — the search and the indexation grid ask what the index field shows

**Adopted:** 2026-12-23 (RDA-588, RDA-589) · **Area:** `component_relation_index` search operators
(`src/core/search/builders/builder_relation_index.ts`); `dd_core_api` `get_indexation_grid`
(`src/core/section/indexation_grid.ts`)

## Shape before

An index component declares its question: `config_relation.relation_type` (dd96 when absent) and the target sections of its
`request_config` (all when absent). Its cell and the tree badge asked it. Its `*` / `!*` search and the grid the badge
opens asked for dd96 from any section, so for tch60 and tchi59 (dd151) `!*` returned terms in use and the grid of a
`TCH:37` badge opened empty.

## Shape after

- `*` / `!*`: the record has, or has not, a pointer of the component's relation type from one of its target sections.
- `get_indexation_grid`: when `source.tipo` is a `component_relation_index`, the grid lists its relation type, from the
  sections of `sqo.section_tipo` that the component targets (`all` = every target). Any other `source.tipo`: dd96, as
  before. The past-the-page notice asks the same question. Grants, record scope and `withheld_rows` are unchanged.
- A component that declares neither (hierarchy40) answers as before.

## Gates

`relation_index_config_native` ("the search operators ask the cell's question"), `indexation_grid_read_door_native` (g).

**Fixture interaction (DEC-14b):** none; no fixture was edited.
