---
title: An export can no longer grow without limit from one record, a repeated column, a wide breakdown or a large one-answer request, and TSV downloads no longer let a quoted formula through.
type: security
audience: admin
date: 2026-12-13
wc: WC-2026-12-13-export-record-tally
---
Everything one record builds in an export, in every format, now counts towards
`DEDALO_EXPORT_RECORD_MAX_CHARS`: each step through a relation, each value with its separators,
each raw cell, each repeated row copy, each media file the export reads (also when the file has no
export URL) and the parents column. Before, only two of those were
counted, so relations that share their targets could multiply one record into gigabytes. A column
chosen twice now exports once. A breakdown that would create more than `DEDALO_TABLE_MAX_COLUMNS`
columns, and an export answered in one response that would hold more than
`DEDALO_EXPORT_BUFFERED_MAX_CHARS` characters, are refused with a message that says so. A caller's
oversized separator, a chosen column path longer than 32 steps and a `fill_the_gaps` that is not
true or false are refused before the export starts. A streamed export stops at its one-hour lifetime on the next record. A TSV field that starts
with a quote is written quoted, so a spreadsheet import can no longer read it as a formula. See
[tool_export](./development/tools/reference/tool_export.md).

Wire contract: `WC-2026-12-13-export-record-tally`.
