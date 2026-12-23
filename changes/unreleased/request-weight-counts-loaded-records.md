---
title: One request can no longer load or answer more data than its work limit allows.
type: changed
audience: admin
date: 2026-12-23
---
The limit on the size of a response (`SERVER_REQUEST_WORK_UNITS` × `SERVER_REQUEST_EMIT_BYTES_PER_UNIT`,
about 128 MB by default) now also counts the records loaded to build it, the raw data requests and the list
of a term’s indexations. A list loads only the kinds of data its columns show: dates, links, texts, media… A list of
1000 records whose loaded data averages more than about 128 KB each is refused with `request.budget_exceeded`: ask for
a shorter page, or raise the limit. All the texts of a record count together, so a list that shows a title also counts
the transcriptions.
