# WC-2026-12-20-import-refusals-public — an import refusal is `request.invalid` (public): its engine-authored repair sentence reaches the operator

- **Date:** 2026-12-20 (inherited audit 2026-12-19, P2-23; coordinator ruling A, 2026-12-20).
- **Decision:** DEC-12 (gated: `test/unit/error_taxonomy_tripwire.test.ts` A5/A6 — a caught
  value flowing into a `publicMessage` is red, planted; `test/unit/import_ceiling_native.test.ts`,
  `test/unit/report_issue_native.test.ts`).
- **Amends:** WC-2026-12-13-import-ceiling (its refusal code), WC-2026-11-30-explicit-id-ceiling
  (its refusal code and sentence — addendum there), WC-2026-12-20-report-issue-entries (what an
  import issue says), WC-2026-11-28-import-section-membership and
  WC-2026-11-28-import-membership-rdf-files (the refusal code of a foreign component — addendum
  in each).
- **Shape before (TS):** the import refusals threw `request.invalid_data`, an `operator`
  disclosure code, with `publicMessage` set to the operator's repair sentence. `operator` means a
  publicMessage never speaks: a thrown refusal answered "Invalid or incomplete request data", and
  the sentence reached the operator only because report lists copied the exception's `.message`
  — the raw-text channel P2-23 closes.
- **Shape after (TS):** the same throws are `request.invalid` (`caller`, 400, `public`); their
  `publicMessage` is the wire `message` of the envelope and of a report issue, with the
  envelope's / issue's `request_id`. Sites: the import ceiling (`import_ceiling.ts`
  `importCeilingExceeded`), the CSV header width (`import_csv.ts` `refuseCsv`), the CSV worker
  refusal (`tool_import_dedalo_csv` `csvRefusal`), the encoding gate (`ingest_encoding.ts`, both
  throws), the MARC record refusals (`marc21.ts`, all six — the three that had none gained a
  publicMessage), the identifier batch refusal (`import_code_lookup.ts` `batchRefusal`), the Zotero
  two-libraries refusal, the section-membership refusal (`import_section_members.ts`), the
  derived-field refusals (`import_execute.ts`, `import_csv_execute.ts` `assertNoDerivedColumn`),
  the CSV row refusals (`import_csv_execute.ts` `rowRefusal`), the labelled-iri id refusal
  (`import_iri_label.ts`) and the explicit-id headroom refusal (`explicit_id_guard.ts`
  `assertExplicitIdHeadroom` — reached by the import doors AND by `ontology_write.ensureMatrixRecord`,
  an ontology write with an explicit id: the same public sentence is right there, it echoes only
  that caller's own id, the tipo and the bound). The headroom sentence names the caller's id, the
  tipo and the bound; the current counter and the gap — engine state, not the caller's input —
  move to the log line.
- **What a sentence may say (the ruling's condition):** only engine-computed values derived from
  the caller's own input — a file name, a row / byte / item count, the configured bound and its
  key, a tipo, a mode, an id the file carries. Never a caught error's text, a parser / driver /
  library string, a server path or SQL; A5/A6 makes that mechanical (a caught value under any name
  reaching `publicMessage` is red).
- **Client:** none — the error panel and `report_issue_text` render `message` as they did; the
  label is `error_request_invalid`.
- **Reason:** the sentence is the operator's repair instruction (split the file, convert to UTF-8,
  set both columns to the same mode); a 400 that echoes the caller's own input is the intended
  public value of the refusal.
- **Gate reconciliation:** TS-only. No parity fixture replays an import refusal; no fixture change.
