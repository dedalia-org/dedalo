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
  - Leg: a media-only import into an existing record WHOSE INGEST FAILS gives
    `bulk_process_id: null` and leaves the dd800 counter unchanged. (Since the owner ruling
    2026-12-06 a SUCCESSFUL one mints a run — addendum "review fold 971966b7b9..679979e65a".)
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


## Addendum 2026-12-06 — owner ruling: the media write-back is history; review fold 6176a64a95 (S3 #1–#3)

- **Owner ruling (2026-12-06):** the upload write-back (`persistUploadedMedia`) WRITES A TIME
  MACHINE ROW, attributed to the run's `bulk_process_id` when it runs inside one;
  `holdsForeignValue` gets no special case. `UploadedMediaInput.audit` ({userId, bulkProcessId})
  is REQUIRED; the locked transform opens the save path's history under the row lock
  (`beginSaveHistory`/`finishSaveHistory`, the same undo-log pair a component save writes inside a
  run, a plain visible row outside one). `ingestAndPersist(…, record)` takes a required
  `bulkProcessId`: `tool_import_files` passes its lazy run AS A FUNCTION (asked only once the
  ingest succeeded, right before the write-back — a failed ingest mints no empty run; the "no
  empty run" legs stay green), the acquisition commits and zotero their run, `tool_upload` / the MCP media tool / `tool_posterframe` null. The metadata refreshes
  (`persistScannedFilesInfo`, the reconcile) stay unaudited caches.
- **Shape after:** item 4 of the shape list above no longer holds — the ingest's media key IS part
  of the run. A run's revert now REMOVES the records it bore and whose media landed. The
  inherited Open line above and the "Open (owner ruling needed)" line of the previous addendum are
  CLOSED. Legs flipped (`tool_import_files_bounds_native`): multi-match — the visible test99 TM
  row of each target carries the run; crop pair — exactly two crops born, each one's media TM
  row carries the run, the revert reports no skip and both crops are gone (was
  `created_record_kept`).
- **Outside a run** (`media_upload_tm_row_native`): every upload writes one visible row, author =
  uploader, `bulk_process_id` null; the Time Machine panel's per-component list serves it (count
  twin agrees), the preview reads it, and `apply_value` of an earlier upload's row restores that
  well-formed item, audited by its own row. A restore puts back the record's ACCOUNT of the upload
  (files_info + name keys), never bytes — the replaced original lives in `deleted/`, and
  tool_media_versions' sync_files reconciles files_info with the disk.
- **Residual (not this ruling):** the AV transcode and derivative write-backs refresh files_info
  through the unaudited `persistScannedFilesInfo`. Inside a run, a later refresh on a run-born
  record changes the media key with no run row, so D2 may still keep that record
  (`created_record_kept`, reported, never silent).
- **Race wording corrected (S3 #1):** the vanished-record refusal is thrown as `resource.conflict`
  INSIDE the file's import; the batch catch turns it into a plain `errors[]` string of an `ok`
  report ("<file>: record N was deleted while the import ran — import the file again"). No error
  envelope reaches the wire. The throw no longer repeats the file name (the catch prefixes it).
- **Race gate cannot hang (S3 #3):** the wait for the held DELETE races the holder (a failing
  DELETE rejects, never hangs); the `finally` settles the import, and a record a regression bore
  sits at the minted id, already swept.
- **Crop leg (S3 #2):** `toHaveLength(2)`; comment corrected.
- **Mutants red:** the upload's audit dropped (media gate, crop, multi-match, numisdata (f));
  the history never finished (media gate); `tool_import_files` ingest run null (crop,
  multi-match) and eager `await runId()` (the two no-empty-run legs); numisdata ingest run null
  ((f)).


## Addendum 2026-12-06 — review fold 971966b7b9..679979e65a (S2 #1/#2, S3 #3–#10)

- **An audited upload carries EVERY save obligation (S2 #1).** The locked transform's audited
  branch (`writeAuditedItems`, files_info_persist.ts) writes through the record chokepoint
  `persistRecordKeys`: the media key and the dd197 (modified by) / dd201 (modified date) stamps in
  ONE UPDATE, then `afterRecordWrite` — the save event, the observed keys read before/after under
  the row lock, the observer ledger enqueue, RAG `'index'` (the ingest event also indexes; the
  queue dedups, so the second request is harmless). Unaudited refreshes (scan, reconcile, the AV
  transcode's end re-scan, `persistScannedFilesInfo`) keep `writeItems`: caches, no TM row, no
  obligations — the write_obligations_tripwire / matrix_writer_closure / lossless-writeback
  exemptions name that narrowed ground. Gate `media_upload_tm_row_native`: on a test3 record
  with no observer (an observer's own save would re-stamp and mask the upload's), dd197 = the
  uploader and dd201 = today; on zzmup, the save event fired for the section and a same-record
  `refresh_data` observer of the media component emptied its target after the drain. Mutants
  red: the audited branch through `writeItems` (stamp + event/observer legs); the stamp's user
  wrong; the stamp's date the epoch. The event and the observer are inseparable from the
  chokepoint (one call), so no mutant drops one alone.
- **Zotero and bibliography write-backs are gated (S2 #2).** `tool_import_zotero_native` (archive
  PDF leg, needs gs): the test85/test99 visible TM rows carry `report.bulk_process_id`; the run's
  revert has `skipped: []` and removes the born record. `tool_bibliography_acquisition` gains a
  harvest seam (`BibliographySeam.harvest`, `bibliographyHarvestDeps()` — the numisdata twin);
  the commit gate's new leg commits a publication with an OJS-shaped `pdfUrl` served by a
  scripted `hop` (no socket) and asserts the zzbqa14 visible row carries the run, `skipped: []`,
  the publication removed. Mutants red: zotero attachment run null; bibliography ingest run null.
- **A successful media-only import MINTS A RUN (S3 #7/#9).** Outcome stated: since the ruling, a
  media-only import into an existing record whose ingest SUCCEEDS writes one audited media row in
  a run — exactly one dd800, `bulk_process_id` non-null; the revert restores the media key to its
  prior state (absent) and the record stays alive. `bulk_process_id` is null only when nothing is
  written (a failed ingest, every file skipped). The two older "mints no run" legs are renamed to
  say they cover a FAILED ingest. Mutant red: the import's media write-back run null.
- **Stale premises rewritten (S3 #3/#8):** the import_files RUN header and existence-check
  comment, the files_info_persist header, tool_update_cache's writer comment.
- **Open — translatable media lose other languages' items (S3 #10, owner ruling 2026-12-06):**
  the media models are ONE unsliced lane (`isLangSlicedModel`: a model with a `resolveData` is
  never sliced), so a Time Machine restore AND a component save overwrite the WHOLE media key
  across every language. On test3205, upload eng-1, spa-1, eng-2, then restore eng-1: the key
  becomes [eng-1] and spa-1 is DROPPED from the record (its files stay on disk). This is DATA
  LOSS and PRE-EXISTING (the component save does the same; the upload's TM row did not introduce
  it). The fix is per-language item lanes through history, restore and component save
  (`main_lanes` / `lane_state` / restore, the `beginMediaHistory` sliced branch); it is owned by
  W11 and lands before the RC. Gate `media_upload_tm_row_native` holds the leg "known gap:
  restore drops other-language media items" asserting today's drop — never the contract; the
  fix flips it.
- **Gate content (S3 #4/#5):** the TM preview leg asserts the row's content (its own file name,
  not the other upload's); `apply_value` touches no file (size/mtime/sha256 snapshot unchanged).

## Addendum 2026-12-06 — review fold ab146cd5f8 (S2 #1, S3 #2/#3/#5/#6)

- **An upload never rewrites the SVG envelope from stored `svg_file_data` (S2 #1).** Since the
  audited branch writes through the record chokepoint, its save path turned an item's stored
  `svg_file_data` (the drawing's box at the LAST save) into the envelope file — undoing the
  ingest's `repointEnvelopeRaster`: a raster of another size was drawn in the old box. A legacy
  container the envelope gate refuses (`ENVELOPE_REFUSALS` / `MAX_ENVELOPE_BYTES`) failed the
  upload after its file landed. `buildUploadedMediaItems` now drops `svg_file_data` from every
  item (as the delete reset and the duplicate do); the disk envelope stays the authority
  (WC-2026-08-09). Stored shape after an upload: no `svg_file_data`; `lib_data` kept. Gate
  `media_upload_envelope_native` (real ingest, magick jpegs): a drawn 16×16 image re-uploaded at
  40×24 — the envelope has the new width/height/viewBox, the drawn layer survives, `lib_data`
  survives; a stored `<script>` container does not fail the upload and is never written.
  Mutant red: the container kept (both legs).
- **The transport override is test-only (S3 #2).** `numisdata_acquisition_seam_scope_native`
  S4–S6, census over src/tools/scripts: every `with*SeamForTests` is named by no other
  production file; its AsyncLocalStorage is `.run` only inside it; every `harvestFetch` deps
  argument in the tool is an accessor whose whole body is `return <seam>.getStore()?.harvest;`.
  Planted controls (a production caller, a stray `.run`, an options-built deps argument); real
  mutant red (accessor falling back to a global).
- **Events asserted on the upload's own write (S3 #3):** the save event and the RAG
  `{kind:'index', sectionTipo, sectionId}` request are asserted on test3 (no observer writes
  it), the RAG event naming the uploaded record; the zzmup leg keeps the observer only.
- **Teardown (S3 #6):** the media gates sweep the NEW/SAVE/DELETE activity rows of their records
  (and, for zzmup, by the dd551 payload) and assert residue 0. **Comment (S3 #5):** `writeItems`
  has its own doc comment again.

## Addendum 2026-12-06 — the translatable-media Open line CLOSED

- The Open line "translatable media lose other languages' items" (addendum "review fold
  971966b7b9..679979e65a") is **CLOSED**: a translatable media key has one history lane per
  language — restore, component save and bulk revert touch only the asking language; historical
  `lg-nolan` whole-key rows stay readable, no migration. Contract and gates:
  WC-2026-12-06-translatable-media-lanes. `media_upload_tm_row_native` leg 5 now asserts the fix.

## Addendum 2026-12-17 — a rolled-back portal file may answer an EMPTY run (RCZ-117)

Since RCZ-117 (owner ruling 2026-12-17 (b)) a portal file's add + role writes are ONE transaction
(`inOneFileTransaction`). The run is minted BEFORE it opens (the first-write mint refuses inside a
transaction; the portal add always writes, so this is when the add minted it before). When a role
value is refused, the transaction rolls back and the run stays: an import onto an EXISTING host
(a caller record, a pre-matched id, an existing enumerate id) whose every file rolled back answers
`bulk_process_id: <id>` naming a dd800 run that no Time Machine row carries — the "possibly empty"
case `withRunMintedOnFirstWrite` states. A host the import CREATED for the file ("Add images",
`named`, a new enumerate id) is created and stamped before the transaction and stays (RCZ-117
residual, open): that run is not empty, its revert removes the host, and the file is still
reported in `errors`. Gate: R10 pins the residual. Before, the child committed at the mint,
so the run held a write. The no-portal path stays lazy (rehearsal; a refusal mints nothing).
Gate: `import_files_role_preflight_native` R3 pins the run non-null and empty.

## Addendum 2026-12-17 (b) — a host the import CREATES joins the file's transaction (RCZ-117)

Coordinator ruling 2026-12-17 (owner-delegated, following the owner's (b)): the host record the
import creates for a file — the plain default (the list's "Add images"), a new `named` group, a free
`enumerate` id — is created INSIDE the file's one transaction (`runFile`), with the portal child, the
host's link and every role write. A refused value rolls the host back too: the residual the addendum
above left open is closed. Consequences on the wire and in the run:

- The run is minted before that transaction (the host create always writes). A rolled-back file
  with a created host leaves the run EMPTY, as a rolled-back portal file onto an existing host does
  (the `withRunMintedOnFirstWrite` "possibly empty" case); before, the committed host held a write.
- A file processor's outputs are units of ONE transaction per upload: a refused value on any output
  rolls back the host and EVERY output's child (before, each output committed on its own).
- A processor is told `section_id: null` when its host is created by the import (it does not exist
  yet while the processor runs; a processor only produces files). An existing host's id is passed as
  before.
- A `named` group remembers its host only after the creating file committed: a refused first file
  takes the host with it and the group's next file creates it anew.
- A planned `enumerate` id a concurrent create took first is not born in this run: it is probed for
  scope inside the transaction, as before.

Gates: `import_files_role_preflight_native` R10 (an "Add images" file refused by value leaves no host,
the run empty), R11 control, R12 (`named`: refused first file, second file creates the host anew),
R13 (`enumerate` free id: no record, counter unchanged), R14 (a two-output processor, the second
output refused: no host, no child), R15 control. Mutants red: the create outside the transaction
(R10/R12/R13/R14), the group remembered at the create (R12), one transaction per output (R14), the
enumerate create committed on its own (R13).

## Addendum 2026-12-17 (c) — review fold of 4b6546be36: every committed unit's ingest is tried

- The ingests run after the file's commit, one per unit. One that fails used to stop the loop: a
  later output's committed child stayed linked with no media, and a retry added two more. Now every
  unit's ingest is tried; each failure is its own `errors` line named by that unit's file (a processor
  output's own name), its committed record keeps no media (the run's revert removes it), and the
  processor's "produced no importable output" line is not added when a failed ingest already spoke.
- Narrowed: a processor's outputs share the ONE transaction whenever one adds a portal child or the
  import creates the host. Outputs with no portal on an EXISTING host take the rehearsed path one by
  one (no birth to roll back, a lazy run), as an ordinary file does.

Gates (`import_files_role_preflight_native`): R16 (two outputs, the first never staged: its line, no
media on its child; the second child holds media; imported 1), R8 (an existing host's id is handed
to the processor) and R14/R15 (`section_id: null` for a created host), R13 pinned to the refusal on
the record born at the free id (+ R13c control: created AT the id), R17/R17c (a created host with no
portal, section_resource), R18 (an undeclared component_option skips the file before any host
exists: no record, no run). Mutants red: the ingest loop stopping at a failure (R16), the processor
always handed null (R8), the host created before the unit is prepared (R10–R13c, R17, R17c, R18),
the create outside the transaction (R10, R12–R14, R17).

Review fold of a8078fb694 (same day): the rehearsed path (no-portal outputs on an EXISTING host)
tries every unit's ingest too — each failure its own line, named by the output — so "every ingest is
tried" holds on both paths. Gates: R16b (a split whose outputs are BOTH unstaged: exactly one line per
output, no "produced no importable output" line, imported 0), R16c (two no-portal outputs on an
existing host, the first unstaged: its line, the second ingested). Mutants red: the extra line
restored (`else`, R16b), the rehearsed loop stopping at a failure (R16c).

## Addendum 2026-12-23 (RDA-602) — the ingest's own record writes join the run

- **Before:** `ingestAndPersist` passed the run to the files_info write-back only. The writes the ingest
  makes itself — the declared companions (`target_filename`, `target_duration`) and the PDF
  transcription — carried `bulk_process_id` null. A run's revert left them, and answered
  `created_record_kept` for the records it bore.
- **After:** the door hands its run to the ingest (`IngestInput.bulkProcessId`, same contract: an id, null
  or lazy), and every record write of it carries it. A LAZY run is asked once the file is in place, before
  the first of those writes: a refused ingest still mints none. Applies to every door inside a run:
  tool_import_files, tool_import_zotero, tool_bibliography_acquisition, tool_numisdata_acquisition.
- **Not in a run, by construction:** the OCR job's later overwrite. Only tool_upload asks for OCR, and it
  has no run.
- **Data already written:** a run made before this has null on those rows; its revert behaves as it did.
- **Gate:** `media_ingest_properties_native` and `pdf_transcription_native` (RDA-602 legs: existing values,
  import, revert → the values are back), `bulk_process_id_tripwire` (every record write of
  `src/core/media/ingest` names the run).
