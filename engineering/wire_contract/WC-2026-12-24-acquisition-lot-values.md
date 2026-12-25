# WC-2026-12-24-acquisition-lot-values — an auction lot is imported as printed, or says what it left out

- **Date:** 2026-12-24 (Phase C2 re-audit, RDA-1257, RDA-1421, RDA-1422, RDA-1458, RDA-1459, RDA-968).
- **Decision:** a value the tool cannot read for certain is not stored as a guess; it is reported as printed.
- **Code:** `tools/tool_numisdata_acquisition/server/index.ts`, `server/lib/extraction/parser-utils.ts`,
  `server/lib/acquisition/listing_walk.ts`, `src/core/tools/reason_keys.ts` (`toolErrorBody`).

## Shape before → after

| | Before | After |
|---|---|---|
| `commit_lots` result line | no `fields_unread` | `fields_unread: string[]`, `"<field label>: <printed text>"` of each weight or diameter that can be read two ways (`1,234 g`); its field is empty |
| weight `3,110.35 g`, `3.110,35 g`, `Weight: 1.25 kg` | stored as 3.11, 3.11 and 1.25 | 3110.35, 3110.35 and 1250 (grams) |
| `type_citation` of `RIC 207b`, `RIC 207-210`, `RIC 207(b)` | `RIC-207`, and the Type 207 was linked | `RIC-207b`, looked up as `207b`; `RIC-207-210` and `RIC-207(b)`, not looked up |
| Public remark | only when no design was found | the whole description, always |
| a listing URL with `page` / `p` | read as if it were page 1 | the parameter is dropped; every page once |
| refusal of an unknown URL | named sixbid.com, which cannot be imported | names the sites that can be |
| `*_error` of tool_numisdata_acquisition and tool_bibliography_acquisition; `errors[].error` of `tool_import_rdf::get_rdf_data` | the wire body | a report issue: the same body plus `request_id` (`WC-2026-12-20-report-issue-entries`), never `debug`; the cause is in the server log under it |

- **Client:** the lot's line shows `fields_unread`; the three tools print `(request <id>)` after a failure.
- **Records already stored:** unchanged. A weight imported before from a text with two separators or in
  kilograms is wrong and stays so until it is corrected by hand.
- **Gates:** `test/unit/tool_numisdata_acquisition_commit_native.test.ts` (legs q, r, RDA-1458, RDA-968),
  `test/unit/numisdata_parser_linear_native.test.ts` (V), `test/unit/tool_import_rdf.test.ts`,
  `test/unit/tool_reason_keys_tripwire.test.ts` (toolErrorBody, the embedder gate). No parity fixture
  replays these actions; no fixture change.

## Addendum 2026-12-25 — a lot's text is stored as text (RDF-21)

| | Before | After |
|---|---|---|
| obverse design, reverse design, Public remark (formatted-text fields) | the plain text, raw: `<title page>` and all after it cut by the save, `<plated>` stored and never shown, the lines run together | escaped, one `<p>` per line (`src/core/tools/import_code_lookup.ts` `textAsStored`) |
| a Zotero text of several lines in a formatted-text field | escaped, in one `<p>` | escaped, one `<p>` per line |

Plain-text fields keep the text as it is. Records already stored are unchanged. Gates:
`tool_numisdata_acquisition_commit_native` (q, q2), `tool_import_zotero_native` (RDF-21).
