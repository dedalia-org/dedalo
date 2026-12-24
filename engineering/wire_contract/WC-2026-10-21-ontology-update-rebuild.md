# WC-2026-10-21-ontology-update-rebuild — the ontology update re-derives each tld through the one writer

- **Date:** 2026-10-21 (audit 2026-09-26, Step 5 ONT-1). Amends WC-023's step messages.
- **Decision:** none (owner decisions 2026-09-30, leanings accepted).
- **Shape before (PHP):** `update_ontology` re-derived each imported tld with
  `set_records_in_dd_ontology` over the whole `<tld>0` section — an upsert per record, no
  delete, no transaction. TS kept it (`setRecordsInDdOntology({ wholeSection: true })`), so:
  a node the new package no longer carries stayed in `dd_ontology` forever (`orphaned`
  drift every resolver still served); a record whose `ontology7` named another tld was
  upserted INTO that tld's namespace, silently; the step message was one
  `OK. Request completed successfully for <tld>0` per tld.
- **Shape after (TS):** each imported tld is re-derived by `ontology_state.rebuildOntology`
  (`mainNode: 'existing'` — the registry row is never written by the derive):
  - ONE transaction per tld; a failure rolls that tld back and is an error line
    (`Rebuild of '<tld>' failed and was rolled back`);
  - nodes the package no longer carries are REMOVED (no orphan);
  - a misfiled record is refused and named in `errors`
    (`<tld>0/<id> declares tld '<x>' (parses to node '<tipo>'), not '<tld>' — …`);
  - a tld where only SOME records declare no tld is a warning inside the step message; a tld
    where NONE does is an error (`<tld>: none of N record(s) of <tld>0 declares a tld —
    nothing projected`) — unchanged severity: a warning line in the update panel, fatal in
    the installer and the seed compiler;
  - surviving nodes keep their `dd_ontology` id (id-stable reconcile, not wipe-and-reinsert);
  - every node's `model` column reaches its fixpoint in ONE update. The rebuild parses
    before it writes, so a model node of the same tld is resolved against the parse being
    written, not its stored row: a model the release adds or renames reaches all its
    instances, whatever their ids. PHP's per-record loop only got this right for instances
    above the model's id. A tld derived before the tld that adds or renames one of its
    models is re-inspected after all of them and re-derived when a `model` column is stale
    (pass 2). The step message is that of the tld's last derive, one per tld;
  - a staged GROUPER package (`ontologytype`, `hierarchytype`, `hierarchymtype`) no longer
    takes the installation's groupers away. Its import replaces the whole `<grouper>0`
    section, so a grouper record the installation made for a typology the release lacks (a
    thesaurus or tld of that typology) was wiped, and the orphan sweep would then delete its
    node, leaving every root / thesaurus node under it dangling. Before the derive, every
    typology still referenced — by a record's parent locator (`ontology15`) into
    `<grouper>0`, or by a `<tld>0` root's parent — and no longer backed by a record is re-made
    (`createParentGrouper`, the grouper tld itself not re-registered), one transaction each,
    with a step message `<grouper>: re-made grouper record(s) <ids> — referenced by this
    installation, absent from the package`. A re-made record carries the generic values
    createParentGrouper writes: an installation's own edits to it were already lost to the
    import (unchanged);
  - step messages are the rebuild's own: `Ontology '<tld>' rebuilt…`,
    `Ontology '<tld>' rebuilt with drift`, or `…; N source record(s) declare another tld and
    were skipped`.
  The envelope (v2: `ok`, `msg` prefix, `errors`, the `root_info` extension key —
  WC-2026-08-16-error-envelope-compat-removal) is unchanged; `ok:true` with a non-empty
  `errors` is the warning case.
- **Reason:** `dd_ontology(tld)` is the projection of `matrix_ontology(<tld>0)`; an update
  that leaves orphans or writes foreign nodes breaks the invariant the resolver serves from,
  and only the one whole-tld writer can delete (single-writer tripwire).
- **Gate reconciliation:** TS-native gates `test/unit/ontology_update_shell_native.test.ts`
  (G1a no orphan + in sync, G1b id stability) and
  `test/unit/ontology_derive_packages_native.test.ts` (G1c orphan + foreign, G1d main-node
  mode, G1f model fixpoint, G1g wholesale failure + unsafe-tld refusal, G1h installation-made
  grouper records re-made, with the bare-rebuild control). No parity gate replays `update_ontology`'s step messages; no re-harvest.

## Addendum 2026-12-07 — HELD nodes are not orphans and not drift (staged machine-name config D1–D3)

- **Shape before (TS):** the one writer upserted every parsed node and deleted every stored row
  the parse did not produce.
- **Shape after (TS):** `rebuildOntology` / `inspectOntology` / the activation compute ONE held
  set (`OntologyState.held: [{tipo, source, defects, hasRow}]`), judged after the model
  fixpoint (a held MODEL node keeps its last good row visible to the fixpoint, so its instances
  still resolve). A held node is never written, its last good row is EXCLUDED from the orphan
  delete (D1), a held node with no row gets none (D3); it is excluded from
  missing / stale / orphaned, so `inSync` converges (held is its OWN channel, not drift) —
  `rebuildConverged`, the activation (`settled`, not re-derived), `hasStaleModel` and the
  ONTOLOGY reconcile (`detail.held`, never applied) all hold over it. A converged rebuild's
  message names the held nodes (` — N node(s) held: machine-name configuration incomplete, not
  applied until complete (the last good row is kept): <source> <tipo> (<kinds>[; no row])`);
  `deriveOntologyPackages` (installer, client update, seed) carries that line in `messages`,
  never `errors` (D1); pass 2 also revisits a tld whose first rebuild held a node. A held row
  whose machine-name pair is NULL is filled through the rows-only door, so the boot derive
  stays idempotent (`MachineNameDeriveOutcome.rebuilt[tld].held`). The identifier-grammar
  repair keeps held rows out of its pre-delete / reclaim (`detail.kept_held`). The RELEASE
  doors refuse a held node, listing them (D2): the seed compiler (`seed_build_child.ts`
  compile + verify, through `ontology_state.ts releaseSyncLines`) and the export
  (`tool_ontology_parser export_ontologies`, before step 1 AND again after the dumps, before
  `ontology.json` is written — `tool.action_failed`; a hold found at the re-check leaves the
  manifest unwritten, so the new dumps stay unverified for consumers); the test-TLD
  materializer refuses one too.
- **Gate reconciliation:** `ontology_state_native` (held legs: row kept, no row (D3), re-projected
  once complete), `ontology_update_shell_native` ONT-1 G1c (an update whose package carries a
  defective record: ok, row kept, named in the messages, in sync),
  `ontology_derive_packages_native` (G1c held; G1e a held-only tld is settled; G1f the
  removed-model instance is held as `model_unresolved` at its last good row — was: rewritten
  with a NULL model; a cross-package model leaves no hold),
  `ontology_node_staged_config_native` G4 (NULL-pair fill + idempotent boot derive, export
  refusal before any step and at the pre-manifest re-check, the seed release check
  `releaseSyncLines`, the materializer's refusal, the identifier-grammar repair's
  `kept_held`). Frozen store untouched; no re-harvest.

## Addendum 2026-12-24 — a grouper record that cannot be made is one error line (RDA-1531)

One reference to a grouper with an id out of range stopped the whole derive: the packages were imported and nothing
was derived. Now each grouper is made on its own. One that cannot be made adds a line to `errors` naming the grouper
and the records that name it as parent; the other groupers and every selected tld are derived. Gate:
`ontology_derive_packages_native` G1h, `ontology_grouper_explicit_id_native`.
