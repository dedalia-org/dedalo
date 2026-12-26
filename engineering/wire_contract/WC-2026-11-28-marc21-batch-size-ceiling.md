# WC-2026-11-28-marc21-batch-size-ceiling — a MARC21 import run reads at most 64 MB in total, measured before any byte is read

- **Date:** 2026-11-28 (RC delta audit RCD-23; DOS-04 / T1-S18 class).
- **Decision:** DEC-12 gate `test/unit/marc21_ingest_ceiling_native.test.ts`
  (A one file over, B two files over together, C exactly the ceiling read,
  D an entry listed twice counts twice, E a non-`.mrc` entry never counts,
  F a missing entry, G the bounded door refuses a file that grew after it was
  measured, at the batch's remaining budget — sparse all-NUL fixtures, so a
  refusal without a `record 0` parse error proves it happened before the read).
- Code: `tools/tool_import_marc21/server/index.ts` (`MARC21_BATCH_MAX_BYTES`,
  `stageMarcBatch`, `assertMarcBatchWithinCeiling`, `readMarcBatch`),
  `src/core/tools/ingest_encoding.ts` (`readBoundedBytes` exported for binary doors).

## Shape before

- **PHP (v6, frozen v7):** `process_marc21_file` read every file whole; no bound.
- **TS until now:** `import_files` read each staged `.mrc` with
  `Bun.file().arrayBuffer()` (no stat — any size, up to the upload cap per file,
  any number of files) and held the mapped records of every file in one array
  before the first write. The CSV (T1-S18) and Zotero (C51) doors were bounded
  at `CSV_INGEST_MAX_BYTES`; MARC21 was not.

## Shape after (TS)

- ONE bound per RUN, `MARC21_BATCH_MAX_BYTES` = `CSV_INGEST_MAX_BYTES` (64 MB),
  summed in bytes on disk over every `.mrc` entry the run reads. On the BATCH,
  not per file: the batch-duplicate refusal (`resolveMappedCodes`) needs every
  mapped record before the first write, so the batch is what is held.
- Over it: `import_files` THROWS `media.too_large` before any file is read or any
  record written. Public sentence: one file — `oversizedIngestSentence` (the file,
  its size, the limit); several — `The MARC21 batch is too large to import (<n>
  bytes in <k> files; the limit is 64 MB for one import). Import the files in
  smaller batches.`
- Each file is read through `readBoundedBytes` at the batch's REMAINING budget; a
  file that grew or changed after it was measured is a per-file `errors` line
  (the door's sentence), never buffered whole.
- Unchanged: non-`.mrc` entries are skipped silently; a missing staged file is
  `<name>: staged file not found`; the report shape.

## Reason

One Bun process serves every user: a level-2 cataloguer staging large `.mrc`
files exhausted shared memory (2 GB per file, unbounded count, every record held).

## Gate reconciliation

No parity gate covers `tool_import_marc21` `import_files` (TS-native gates only);
no fixture change, no re-harvest.

## Addendum 2026-12-24 (RDA-1114) — 64 `.mrc` files, counted as files

- **Shape before:** more than 64 entries of ANY kind in `files_data` → `request.invalid_options`,
  `Too many files in files_data (max 64)` (SEC7-038).
- **Shape after:** only `.mrc` entries count. Over 64: `This import holds <n> .mrc files; one import reads
  at most 64. Import them in smaller batches`. The whole list is bounded and charged as any list a request
  carries (`request.budget_exceeded`), as tool_import_zotero does.
- **Gate reconciliation:** `marc21_ingest_ceiling_native.test.ts` H. No fixture change.
