# WC-2026-12-20-report-issue-entries — a report's failure entries carry a registered body and a request id, never the exception's text

- **Date:** 2026-12-20 (inherited audit 2026-12-19, P2-23; CODE_QUALITY_PLAN decision 1,
  Q1.4).
- **Decision:** DEC-12 (gated: `test/unit/error_taxonomy_tripwire.test.ts` A5/A6 — the AST
  dataflow census `scripts/lib/raw_text_flow.ts`, zero, no exemption; the per-surface outcome
  legs listed below).
- **Shape before (TS):** an `ok:true` report — an import's per-row / per-file failures, a
  maintenance widget's `errors[]`, a diffusion job's result lines, an update run, a
  tool's per-item report — put the caught exception's own text in the entry
  (`` `${key}: ${error.message}` ``, `{ error: err.message }`, `String(error)`): Postgres
  messages, file-system paths, upstream bodies and the log-only `.message` of a DedaloError,
  outside every disclosure ladder (no ladder runs on `data`). The regex ratchet had 26
  `admin_report` surfaces enumerated as exempt.
- **Shape after (TS):** an entry is a fixed engine sentence, or a **ReportIssue**
  (`src/core/errors/report_issue.ts`):

  ```json
  { "code": "maintenance.action_failed", "message": "<registry sentence>",
    "label_key": "error_maintenance_action_failed", "request_id": "<id>",
    "subject": "<which item — engine-authored>" }
  ```

  — the converter's own body (`toErrorBody`: registry or vetted public sentence, filtered
  details; never the `debug` block, an issue being stored data), plus the request id and
  the item. The caught value is LOGGED with that request id. Report lists are typed
  `ReportEntry = string | ReportIssue`. Where a job result is a string list (diffusion), the
  line is `<registered sentence> (<code>[, request <id>])`
  (`src/diffusion/report_line.ts`). A row that keeps its fixed `msg` gains `error:
  ReportIssue` beside it.
- **Client:** `report_issue_text(entry)` (`render_api_error.js`): `<subject>: <label>
  (request <id>)` — the label in the user's language; a string entry renders as before. The
  import tools (`report_entry_text`), the maintenance widgets (system_info, register_tools,
  update_ontology) and tool_ontology_parser map their lists through it.
- **Ops counters:** `GET /api/v1/counters` (a non-envelope surface): a gauge whose source threw
  — a registered provider, `media_jobs`, `background_jobs` — answers `{ "error": <ReportIssue> }`
  (subject: the gauge's name) where it answered `{ "error": "<the exception's text>" }`. A
  scraper reading `.error` as a string reads `.error.code` / `.error.message` now.
- **Identify:** `identify_by_image`'s malformed-profile WARNING and `clusterRecords`' profile
  NOTE stay sentences, built from a report issue: they name the section and carry the registered
  sentence and the request id where they carried the parser's text; and a provider that cannot be built
  declines with an engine sentence (WC-2026-08-15-identify-decline-codes, addendum 2026-12-20).
- **Text surfaces:** the terminal installer, `failAction` folds and log-only messages read
  an entry through `reportEntryText` (`<subject>: <sentence> (<code>, request <id>)`).
- **Single-line outcomes:** an outcome that is one sentence, not a list, follows the same
  rule. A transcriber or translator call that threw answers the issue's registered sentence
  (the SSRF guard's refusal keeps its published `invalid transcriber URL` /
  `invalid translator URL (SSRF)`); an update-status check whose probe threw reads
  `the probe failed (<code>[, request <id>]; the cause is in the server log)`; an installer
  run, a probe, a run file, an archive or an `--write-answers` failure names its class or
  errno and where the full text was logged. The thrown value goes to the log in every case.
- **Reason:** decision 1 — the operator finds the cause in the server log by the request id;
  the payload never carries what threw. Q1.4: no exemption class.
- **Gate reconciliation:** TS-only. No parity fixture replays these reports' failure
  entries; no fixture change.
