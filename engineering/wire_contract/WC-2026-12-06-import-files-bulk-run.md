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
  write. It has a planted control and a floor of ≥ 6 trees and ≥ 30 writes. It LEXICALLY checks
  every site (the spelling `bulkProcessId`, not a run value); the crop-processor pair and
  multi-match, which ingest before their role save, are measured by the real-upload legs of the
  addendum below.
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
    - `bulkProcessId` dropped at the named create and the default create
      (`resolveHostSectionIdRaw`: the `created` and `fresh` records), the `component_option`
      portal `add_new_element` save (`importResolvedFile`) and its role save
      (`importResolvedFile` → `setComponentsData`, and its lazy successor);
    - the existing record mints;
    - the role save mints eagerly;
    - the lazy run is never asked.
  - Census: each of the 7 `bulkProcessId` sites of `tools/tool_import_files/server/index.ts`
    (`resolveHostSectionIdRaw` named + default creates; `importResolvedFile` portal
    `add_new_element` save + role save; `importIntoPortal` crop-output `add_new_element` save +
    role save; `importEveryFile` multi-match role save) with the value
    set to `undefined` and with the key removed, 14 in all.
- **Open — CLOSED same day** (addendum below): the vanished-record race guard is gated.

## Addendum 2026-12-06 — review fold ba5db4eb54..cc70e0e665 (S3 #1–#8)

No wire change. The response shape `{summary, errors, imported, bulk_process_id}` is unchanged.

- **The race guard is gated by a REAL interleave** (#3/#5/#8). In `tool_import_files_bounds_native`,
  'a record deleted between the existence read and the create is refused', a transaction holds
  the record's DELETE uncommitted. The import's unlocked existence read still sees the record and
  mints no run, then its create waits on the row (the test waits for `pg_blocking_pids`). The
  delete commits and the create gives birth. Result: `resource.conflict` "record N was deleted
  while the import ran", `bulk_process_id: null`, the dd800 counter unchanged, no record left.
  The guard's condition is now `bornNow && exists`: the record was seen, so no run was minted.
  The always-true `firstWriteRun !== null` clause is dropped. Mutants red: guard removed;
  `!exists`.
- **target_filename mints no empty run** (#4/#7). An unlocked emptiness read runs before
  `runFor()`, as target_date does; the locked re-check stays the authority. Leg: a re-import into
  an existing record whose target_filename is filled gives `bulk_process_id: null`, the dd800
  counter unchanged, and the stored value kept. Mutant red: pre-check removed.
- **Crop pair and multi-match measured by outcome** (#6), with a real jpeg (ImageMagick) staged in
  the SUITE media root:
  - multi-match (`match_freename`, two records holding the filename, caller section `test65`):
    both ingest; every TM row the import wrote carries the run; the revert removes the role write.
  - crop pair (`crop_50`, a white photo with two 220 px discs, onto an existing host's `test80`
    portal twice): both crops are born as portal children; every TM row the import wrote, on the
    host and on both crops, carries the run; the revert removes the host's role write and both
    locators.
  - Mutants red: the multi-match role save (`importEveryFile`) with no run, and with no run on all
    but the last target; the crop-output `add_new_element` save and role save (`importIntoPortal`)
    each with no run.
- **Open (owner ruling needed):** a REAL ingest's born records survive the revert. The media
  persist writes the media key with no Time Machine row, so D2 (`bulk_revert_records.ts`
  `holdsForeignValue`) reads the run's own born record as holding a FOREIGN value and keeps it,
  reported as `created_record_kept`. The crop leg pins that report (never a silent keep). The
  failing-ingest legs above revert whole because no media was written. Closing it needs the media
  persist to be run-attributed (a TM row, or a run-owned media marker D2 accepts). That is a
  decision on the media write path and D2, not on this tool.
- **Mutant sites are named by anchor** (#1), not by line.

