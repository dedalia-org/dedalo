# WC-2026-11-28-asr-transcript-locked-fill — ASR transcript fill-when-empty decided on the locked row

- **Date:** 2026-11-28 (RCD-40 sibling, rc delta audit 2026-11-27 completeness critic). Twin of
  WC-2026-11-28-import-files-locked-fill and the pdf_transcription `decideUnderLock` write.
- **Decision:** none new — the locked read-modify-write law every whole-key writer follows
  (`readMatrixKeyForUpdate`, `src/core/db/matrix_write.ts`).
- **Shape before:** `saveTranscriptionResult` (`src/core/tools/transcription_asr.ts`, the save of
  the detached `check_background_transcriber_status` poll) decided "component already has data —
  skipped" on an UNLOCKED read (`readMatrixRecord`, no transaction), then saved
  `[{action:'update', id:1}]`. An uncommitted curator transcript in the same lang read as empty;
  the save waited on the curator's row lock and then REPLACED item 1 with the machine text.
- **Shape after:** ONE transaction from the check to the save (`saveIfSliceEmpty`):
  `readMatrixKeyForUpdate` takes the row lock (`FOR NO KEY UPDATE`), the items are decoded through
  `readComponentItems` on the locked re-read, `hasExistingTranscription` decides per lang slice,
  and `saveComponentData` JOINS the transaction. A transcript committed meanwhile is waited for and
  SEEN: the job's outcome is the existing skip sentence (`saved:false`). Unchanged: the write
  door, the id-1 slot, the outcome messages, refusal codes, the envelope.
- **Gate reconciliation:** `test/unit/transcription_asr_fill_when_empty_locked_native.test.ts`
  (test3 runtime records, test17; two-connection interleave proven by `pg_blocking_pids`: A1 same
  lang — curator stands; A2 other lang — both stand; A3 empty record filled as id 1; A4 filled
  slice left alone). Red before A1. `tool_lossless_writeback_tripwire` evidence moved to
  `#saveIfSliceEmpty`, its "honest limit" retired. No parity gate reads this path; no fixture
  change, no re-harvest.
- **Addendum 2026-11-28 (review round 2):** (1) the check reads the slice the save WRITES —
  `effectiveSaveLang` (`src/core/ontology/resolver.ts`): a non-translatable target without lang
  versions stores `lg-nolan`, so the request-lang check never saw a stored transcript there and the
  id-1 update replaced it (pre-existing). (2) the door owns the refusal rollback: the save joins
  the door's transaction, so `runSaveAtomically`'s ok:false rollback no longer applied; an ok:false
  save now THROWS `TranscriptSaveRefused` inside the transaction (rolled back) and is mapped back to
  `{saved:false, msg:<save message>}` outside — the pdf_transcription `TranscriptionRefused` shape.
  Outcome messages unchanged. Gate legs A5 (lg-nolan curator stands vs an lg-eng job) + A5c
  control, A6 (a forced post-write refusal leaves nothing committed). Red before A5, A6.
