# WC-2026-12-23-diffusion-withdrawal-doors — what a withdrawal reaches, what it records, and what an unknown domain means

- **Date:** 2026-12-23 (RC deep audit, Phase C2: RDA-402, 407, 445, 488, 522, 523, 533, 534, 553).
- **Code:** `src/core/diffusion_bridge/{diffusion_delete,diffusion_map,diffusion_graph,published_files,record_verdict}.ts`,
  `src/diffusion/targets/mariadb/public_tier_reconcile.ts`, `src/diffusion/writers/files.ts`,
  `src/diffusion/plan/virtual_tree.ts`, `src/core/install/hierarchy_reset_debt.ts`.

## Shape before → after

| Case | Before | After |
|---|---|---|
| a DELETED record whose element does not compile | never withdrawn, retried for ever; its target not scanned | withdrawn by the settle and the reconcile: no plan publishes a record that does not exist. An existing one still waits (WC-2026-12-17-diffusion-unjudgeable-plan) |
| a debt of an element that left the domain and no longer compiles | retried for ever | terminal, `no longer publishes section` |
| `DEDALO_DIFFUSION_DOMAIN` unset after publishing, or matching no domain node | "nothing is published": a delete ledgered nothing, `rebuild_media_index` emptied the marker store and answered OK, the reconcile judged markers with no plan | a delete ledgers ONE record-level pending row; the rebuild (while markers exist) and a thesaurus reset are refused with `media.operation_failed`, whose message names the key; the reconcile lists the markers under `unjudgeable` |
| files the previous engine published under its own names (`<class>_<st>_<id>_<user>_<date>.rdf`; `xml/<st>_<id>_<user>_<date>.xml`) | the canonical file was withdrawn, these stayed public | found by the scan, whatever section they name (a section no element publishes any more included: RDA-1237, addendum), and withdrawn with the record by every door |
| a ghost the reconcile removed | the publication history still said `published` | one `unpublished` dd1758 row per element that published it there, `decided_by: reconcile` |
| marker ghosts | one store call and one durable flush EACH | one per (table, section); a group that fails is retried marker by marker |
| a run's own file withdrawal | `unpublished` ledgered before the directory was fsynced | fsynced once per directory before the answer; a refused fsync leaves its records pending with the reason `record file removed, but its removal is not confirmed on disk (cause in the server log)` |
| an element alias and its real element (or two aliases of one) that alias different tables (RDA-618) | the delete side kept ONE set of aliased tables under the real element, the last one read: a deleted record was withdrawn from a table no run had written, and stayed in the one it was published in | each element has its own set, the one its run compiles |
| a node relating several sections | the run could publish a second one through it, which the delete map never withdrew | its FIRST related section, for the plan, the delete map, the inspector and the rdf file name |

Not covered: a previous-engine `*_combined.xml` names no record, so no door can attribute it; an old copy of
a record that is still publishable is not withdrawn; a `xml/<st>_<id>_<user>_<date>.xml` file is out of
reach while the domain declares no xml element with a service name (no file directory is read then). A marker or a global row alone writes no history row.

## Gate reconciliation

`test/unit/diffusion_unpublish_identity_native.test.ts` (RDA- legs), `test/unit/diffusion_unlink_fsync_native.test.ts`.
Each guard removed → red. No parity fixture covers these doors.

## Addendum 2026-12-24 — "has published" is proven by what survives retention (RDA-1195)

The row "`DEDALO_DIFFUSION_DOMAIN` unset after publishing" held only while the ledger still had a
`published` row, and `DEDALO_DIFFUSION_LEDGER_RETENTION_DAYS` pruned them all. Now:

- `pruneSettledLedgerRows` never removes the NEWEST `published` row, whatever the window (one row more
  than before stays in a fully aged ledger; the prune report counts it neither as candidate nor deleted);
- where an earlier prune already took every row, anything in the marker store (a public marker or a
  published database) is proof too — the proof `rebuild_media_index` already used.

Gates: `diffusion_unpublish_identity_native` (RDA-1195), `retention_prune_batched_native` (keyset leg).

## Addendum 2026-12-24 — files of a section no element publishes any more (RDA-1237)

The scan judged v6's flat `xml/` directory only for the sections some xml element publishes today, so
a file of a section dropped from publication was neither a ghost nor named anywhere. The flat directory
is now judged for every section found in it, each file once; a run scoped to such a section reads
the file directories too. A delete of such a record has no xml target: its file is the reconcile's.

Gate: `diffusion_unpublish_identity_native` (RDA-1237).

## Addendum 2026-12-25 — a leftover of a section on a table this version does not hold (RDF-2)

Judging every section found in the tier reached sections whose ontology node names a `matrix_table`
outside this version's set: the verdict read refused them (`ontology.invalid_node`) and the whole
`public_tier` run ended, dry or apply. Such a section is now named in `detail.unjudgeable`
(`<store> <target> <section>: the section stores its records in '<table>', …`) and none of its
markers, rows or files is judged; the rest of the scan completes. The apply's re-check removes
nothing of it: its line in `apply.failed` names the table too.

Gate: `diffusion_unpublish_identity_native` (RDF-2).
