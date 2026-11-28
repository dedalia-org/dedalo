# WC-2026-11-28-ocr-langs-probe-memo — `pdf_ocr_langs` is a single-flight answer, at most one minute old

- **Date:** 2026-11-28 (RC delta audit RCD-39, S3).
- **Decision:** none needed — the audit's recommendation (single-flight TTL memo, ~60 s); the
  payload shape is unchanged.

## Shape before (TS, the defect)

`get_system_info` (`src/core/api/handlers/system_info.ts`) and the upload OCR door
(`tools/tool_upload/server/index.ts`) called `installedTesseractModels`
(`src/core/media/engine/ocr_langs.ts`), which spawned `tesseract --list-langs` (un-niced, 10 s
cap) on EVERY call: N parallel authenticated calls forked N processes. `pdf_ocr_langs` was
computed per request.

## Shape after (TS)

`installedTesseractModels(path, now?)`: callers within `TESSERACT_LIST_LANGS_TTL_MS` (60 000)
of a probe of the SAME binary path share its promise — in-flight callers await the one spawn,
later callers reuse the settled answer, a failed probe (empty set) included. One slot, keyed by
path (config: one value per process); each caller gets its own `Set` copy. Fork rate: at most one
per binary per minute. `pdf_ocr_langs` / the OCR door's model check may lag a language pack
installed after boot by up to that minute (before: immediate). Payload shape byte-identical.

## Reason

An authenticated, unthrottled read must not let a client fork processes on the server at will.

## Gate reconciliation

No frozen fixture carries `pdf_ocr_langs` freshness; no fixture edit. Gate:
`test/unit/system_info_ocr_probe_memo.test.ts` (counting scratch binaries: 50 parallel
`buildSystemInfo` → 1 fork; TTL reuse + re-probe past it; failing binary coalesced and reused;
path-keyed slot; per-caller copy). Module-state census entry:
`core/media/engine/ocr_langs.ts:lastListLangsProbe` (`module_state_tripwire`).
