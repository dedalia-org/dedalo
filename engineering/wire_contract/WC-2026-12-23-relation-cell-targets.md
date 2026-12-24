# WC-2026-12-23-relation-cell-targets — which targets a flat relation cell shows (RDA-133/134/135/157/181/223/226)

**Adopted:** 2026-12-23 · **Area:** relation_list grid, Referencias, related labels, dataframe slots, media external source

## Shape before

SEC7-085/089/091/095 added gates to the interactive cells that refused legitimate content:

- a remote record of an external service and the root user (`dd128/-1`) resolved blank;
- the children a curator put in an explicit `request_config` were blank for a reader without a grant on the target
  section, though the edit form serves them (owner D3/D4);
- a frame kept on a sibling section was judged at the frame's section, where its main has no grant for anybody:
  unreadable to every non-root user on a direct `get_data`;
- the external URL of an image reached through an authorized portal was withheld.

And three ways left content open or unbounded: a section read or a Time Machine list naming the slot as a column served
the frames of mains the caller may not read; the frames of one item and the items of an IRI resolved without a ceiling.

## Shape after

- **Targets.** Explicit children: served at the subdatum floor, the target record in the reader's scope. Implicit
  children: a grant on the target section too. Remote records and the root user's label are shown.
- **Computed inverses.** A pointer of `component_relation_children` the reader may not read is existence only (section
  and id), as a `component_relation_index` pointer is.
- **Frames** are served to who may read their main, judged at the section the main lives in, by every door that reads
  the slot: direct `get_data`, a section column, a Time Machine column.
- **External source.** A reader with a grant on the image column needs one on the IRI column. A reader who sees the
  image only through an authorized relation is given its URL with it.
- **Windows.** The frames of one item and the items of an IRI end at 500 with `… (N)`, charged 10 units each at
  `relation_list.targets`. An export is not cut.

## Gates

`relation_forward_cell_bounded_native`, `frame_sibling_scope_native`, `tm_preview_grant_native`,
`sec7_s3_wave1_authz_read_native`, `scope_records_native`, `read_record_address_native`.

**Fixture interaction (DEC-14b):** none; no fixture was edited.

## Addendum 2026-12-23 — a withheld target says so (owner ruling C6; RDA-303/304)

A STORED target the reader may not open was dropped, so a cell or a tree node looked empty. It now answers the
label `restricted`, as the edit form and the list labels do, in the flat relation cells (`relation_list`,
related search) and in the term and labels of a thesaurus tree node. No section or id goes with it. The
tree's portal term is judged by the record the locator names, as the cell is.

Unchanged: a target record that is gone stays blank; an implicit child on a section the reader has no grant on
stays silent; an export drops the target (its frontier accounts for it). Gates: `relation_forward_cell_bounded_native`,
`sec7_s3_wave1_authz_read_native`.

## Addendum 2026-12-24 — the oral history widgets follow the law (RDA-941)

`descriptors` and `media_icons` read the linked recordings, and the terms indexed in them, without asking for the
reader's record scope. Now (`widgets/widget_common.ts` `linkedRecordAccess`):

- a recording the reader may not open is ONE row of the `descriptors` grid, holding `restricted`, and is not read;
  `media_icons` keeps its id and shows `restricted` for the time code;
- a term the reader may not open keeps its row, with `restricted` for its text;
- the `indexation` total counts the rows of the grid;
- publication and export drop a withheld recording or term with no mark (`media_icons` keeps the row, with its
  id and no time code).

Gate: `info_widget_native` ("a tape or a term outside the reader's record scope is withheld").
