# WC-2026-12-06-import-files-bulk-run — a tool_import_files batch is ONE revertable bulk run

- **Date:** 2026-12-06 (RC deep audit RCX-146 residue; lane W11).
- **Why:** `import_files` is background-runnable and writes records (enumerate / named / default
  creates, the portal `add_new_element` creates, the ddo_map role saves) with NULL
  `bulk_process_id`, so `bulk_revert_process` had nothing to key on — a wrong batch could only be
  undone record by record. It stood as the one PENDING entry of the `bulk_process_id_tripwire`
  background-writer census (WC-2026-11-30-acquisition-commit-bulk-run, its Open line).
- **Shape before:** no dd800 for a file import; every create/save of the batch unstamped.
- **Shape after:** (`tools/tool_import_files/server/index.ts importFiles`)
  1. The batch runs inside `withRunMintedOnFirstWrite`: the shared `createBulkProcessRecord`
     (label `Import files: N file(s) into <section>`) is minted at the batch's FIRST write and is
     live while the batch runs (a revert of it is refused until it ends). Every write site asks
     `runId()` before its own transaction opens (the mint is refused inside one).
  2. The id is threaded into every `createSectionRecord` (birth marker: enumerate, named,
     default), both portal `add_new_element` saves (the created media record is born into the
     run) and every `setComponentsData` role save (`target_filename`, `target_date`,
     `input_component`).
  3. The enumerate id's counter headroom is checked once more BEFORE the mint (unlocked), so a
     refused id leaves no empty dd800; the check inside the create's transaction stays the
     authoritative one. A batch that writes nothing answers `bulk_process_id: null`.
  4. The media ingest's files_info persist is a TM-less metadata write (files_info_persist.ts)
     and is not part of the run.
- **Response shape:** `import_files` `data` gains `bulk_process_id` (number | null) — additive;
  the client panel reads `summary` / `errors` / `imported` only.
- **Open (inherited, needs a decision):** the ingest's media key is the same TM-less write-back
  that makes the revert KEEP the acquisition's run-born image records (`created_record_kept`,
  reported). By the same mechanism a file-import record whose media landed is expected to be kept,
  not deleted — NOT gated here: the leg's files are never staged (the ingest fails after the
  record and its role writes), and no suite harness stages a real ingest for this door. The two
  remedies are listed in WC-2026-11-30-acquisition-commit-bulk-run.
- **Gates:** `test/unit/tool_import_files_bounds_native.test.ts` 'RCX-146' — two enumerated files
  plus an `input_component` form value: ONE dd800 minted, every TM row of both records carries
  it, the revert deletes both; a batch of refused names mints none; the headroom legs assert no
  run on refusal and a run on the admitted control. `bulk_process_id_tripwire`: PENDING emptied
  (shrink-only leg). Mutants red: role saves unstamped, enumerate create unstamped, a run minted
  per write, the headroom pre-check removed.

## Addendum 2026-12-06 — review fold d8173b887b #1-#4

- **Every write site is gated, per mode** (`tool_import_files_bounds_native` 'RCX-146', using the
  failing-ingest technique):
  - named mode: two files sharing a base name give ONE record; every TM row carries the run; the
    revert deletes it.
  - "Add images" (section mode, `component_option` portal `test80`, no caller record): a fresh
    host per file plus its portal-born record. All four are stamped and the revert deletes all.
  - portal onto an EXISTING host (`import_mode: 'default'`): the born record and the host's
    portal-save rows carry the run. The revert removes the born record and the locator; the host
    stays. The host's save-before BACKFILL row of its prior value is unbulked by design and
    excluded by value.
- **Derived census** (`bulk_process_id_tripwire` 'every record write of a minting tool names the
  run'): in every minting tool server tree, each `createSectionRecord` / `saveComponentData` /
  `setComponentsData` / `deleteSectionRecord` / `duplicateSectionRecord` call passes a
  non-null/undefined `bulkProcessId`, the `...runBirth(` spread, or is the dd800 record's own
  write. It has a planted control and a floor of ≥ 6 trees and ≥ 30 writes. It covers the
  crop-processor pair and multi-match, which ingest before their role save and so cannot use the
  failing-ingest technique.
- **No empty run** (#4):
  - An enumerated file whose record already EXISTS mints no run. Existence is asked unlocked
    before the mint. A record that vanished in between and is born with no run is refused
    (`resource.conflict`, rolled back).
  - `setComponentsData` takes the run as a function and asks it only right before a save that
    will happen, so a map whose roles write nothing mints none.
  - Leg: a media-only import into an existing record gives `bulk_process_id: null` and leaves the
    dd800 counter unchanged.
- **Mutants red:**
  - Runtime legs:
    - `bulkProcessId` dropped at the named create (:1300), the default create (:1310), the portal
      `add_new_element` save (:1438) and the role saves (:1473 and its lazy successor);
    - the existing record mints;
    - the role save mints eagerly;
    - the lazy run is never asked.
  - Census: each of the 7 sites (:1300, :1310, :1438, :1473, :1555, :1582, :1851) with the value
    set to `undefined` and with the key removed, 14 in all.
- **Open:** the vanished-record race guard (a birth with no run → refused) is not gated. It needs
  a delete between the unlocked existence read and the create.
