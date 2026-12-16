# WC-2026-12-16-import-files-progress-bounded — tool_import_files progress frames carry an error tail and a count; per-file report sentences are converted

- **Date:** 2026-12-16 (RC Phase C2 — workstream Z10, RCZ-009, RCZ-152).
- Code: `tools/tool_import_files/server/index.ts` (`boundedFilesData`, `publishSettled`,
  `importFileSentence`, `nextFileTurn`), `src/core/db/explicit_id_guard.ts` (`publicMessage`).

## Shape before

- `import_files` published one progress frame per settled file, each carrying the WHOLE growing
  `errors[]` (every frame rewrites the job's pfile): a batch of N cheap-failing files serialized
  O(N²) error lines synchronously, with no event-loop turn between files.
- `files_data` was bounded only by the options bag size (~174 k `{}` entries).
- A per-file report entry was `<raw name>: <(error as Error).message>` — a DedaloError's LOG-ONLY
  message (the door name, raw client input) or a raw fs text naming absolute server paths.

## Shape after

- **Request:** `files_data` past `SERVER_REQUEST_MAX_ARRAY` entries → `request.budget_exceeded`,
  raised by the gate's target extractor (`importFilesTargets`) before the background job forks;
  the entries are charged to the request work budget.
- **Progress frame** (`data` of a running job frame): keys `msg`, `counter`, `total`, `total_ms`,
  `current_time`, `file` unchanged; `errors` is the LATEST 20 failures (was: all); new
  `errors_total` (number) is the count. Frames are throttled to one per 200 ms, the last file's
  always published. The client reads per-file failures only from the terminal report, so no client
  change.
- **Terminal report** (`data.errors`): one entry per failed file, `<decoded file name>: <sentence>`,
  the sentence being the thrown DedaloError's `publicMessage` when it wrote one, else the code's
  wire sentence (`wireMessage`) — the rule `tool_import_marc21` / `tool_import_zotero` already
  follow. Never `.message`. A multi-target match whose staged source is missing is refused
  `tool.target_not_found` ("The uploaded file '<name>' is no longer staged — upload it again")
  before the copy loop. `assertExplicitIdHeadroom` gains a `publicMessage` (its sentence without
  the door name), so the counter-raise refusal stays readable in import reports;
  `request.invalid_data` is operator-disclosure, so HTTP error bodies are unchanged.
- **Fixtures:** no frozen gate covers an import_files job frame; no re-harvest.

## Gates

`test/unit/import_files_batch_progress_native.test.ts` (A: maxArray+1 refused at the extractor,
maxArray passes; B: 2000 cheap-failing files — frames ≤ elapsed/200 ms + 2, each ≤ 20 errors,
serialized bytes < 200 B/file, ≥ 1 event-loop turn per file, every file reported, no run minted;
C: no log-only sentence on the wire). All three red on the pre-fix handler.
`error_taxonomy_tripwire` A6: the tool_import_files exemption removed (0 raw sites).
`tool_import_files.test.ts`, `tool_import_files_bounds_native.test.ts` updated to the wire sentence.
