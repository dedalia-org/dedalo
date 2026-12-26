# WC-2026-11-28-zotero-batch-size-ceiling — a Zotero import run reads at most 64 MB of exports in total, measured before any byte is read

- **Date:** 2026-11-28 (RC delta audit RCD-49; DOS-04 / T1-S18 class; the
  Zotero twin of WC-2026-11-28-marc21-batch-size-ceiling).
- **Decision:** DEC-12 gate `test/unit/zotero_batch_ceiling_native.test.ts`
  (A two exports over together, B exactly the ceiling read, C an entry listed
  twice counts twice, D a non-`.json` entry never counts, E an export over the
  ceiling on its own stays the C51 per-file error and does not count, F a missing
  entry, G the bounded door refuses an export that grew after it was measured, at
  the batch's remaining budget, with the stated limit and advice pinned — sparse all-NUL fixtures, so a refusal without a
  per-file parse error proves it happened before the read).
- Code: `tools/tool_import_zotero/server/index.ts` (`ZOTERO_BATCH_MAX_BYTES`,
  `stageExports`, `assertExportsWithinCeiling`, `readStagedExports`).

## Shape before

- **TS until now (C51, WC-2026-11-12-zotero-csl-json-import):** each `.json`
  export was refused over `CSV_INGEST_MAX_BYTES` on its own, but the BATCH was
  unbounded: every export of `files_data` was read, parsed and its mapped items
  held in one array before the first write (the whole-batch key lookup needs the
  set) — N exports of 60 MB held N × 60 MB.

## Shape after (TS)

- ONE bound per RUN, `ZOTERO_BATCH_MAX_BYTES` = `CSV_INGEST_MAX_BYTES` (64 MB),
  summed in bytes on disk over every `.json` export the run reads. An entry listed
  twice counts twice; a non-`.json` entry (an attachment) never counts; an export
  over the ceiling on its own is unchanged — the C51 `errors` line
  (`oversizedIngestSentence`), never read, not counted.
- Over it: `import_files` THROWS `media.too_large` before any export is read or
  any record written; the exports stay staged. Public sentence: `The Zotero batch
  is too large to import (<n> bytes in <k> exports; the limit is 64 MB for one
  import). Import the exports in smaller batches.`
- Each export is read through `readBoundedBytes` at the batch's REMAINING budget,
  then decoded (`decodeIngestBytes`); one that grew or changed after it was
  measured is a per-file `errors` line, never buffered whole. The line states the
  REAL limit (RCD-49 review): refused at a reduced remainder, the door's own
  sentence would name the remainder as "the limit" and advise splitting the file,
  so it is replaced — an export now over 64 MB on its own gets the C51 sentence at
  64 MB; one that only overran what the batch had left gets `<name>: the Zotero
  batch is too large to import (this export is <n> bytes; <r> bytes were left of
  the 64 MB limit for one import). Import the exports in smaller batches.` Any
  other door refusal (a file that changed) keeps the door's sentence.
- Unchanged: the report shape; a missing staged file is `<name>: staged file not
  found`.

## Reason

One Bun process serves every user: a level-2 cataloguer staging many large
exports in one upload exhausted shared memory before anything was written.

## Gate reconciliation

No parity gate covers `tool_import_zotero` `import_files` (TS-native gates only);
no fixture change, no re-harvest.

## Addendum 2026-12-23 (RDA-173) — one import reads at most 64 EXPORTS; the PDFs do not count

- **Shape after:** `import_files` refuses a list holding more than 64 `.json` exports with
  `request.invalid_options`, before any file is read; the message says how many it holds and to import
  in smaller batches. Attachments are bounded by the request's own array bound only. (Between
  2026-12-18 and this date an unreleased limit counted the PDFs too.)
- **Gate:** `test/unit/tool_import_zotero.test.ts`.
