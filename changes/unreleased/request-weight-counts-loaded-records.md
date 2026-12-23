---
title: One request can no longer load or answer more data than its work limit allows.
type: changed
audience: admin
date: 2026-12-23
---
The limit on the size of a response (`SERVER_REQUEST_WORK_UNITS` × `SERVER_REQUEST_EMIT_BYTES_PER_UNIT`,
about 128 MB by default) now also counts the records loaded to build it, the raw data requests and the list
of a term’s indexations. A list of 1000 records that average more than about 128 KB each is refused with
`request.budget_exceeded`, even if it shows one short column: ask for a shorter page, or raise the limit.
