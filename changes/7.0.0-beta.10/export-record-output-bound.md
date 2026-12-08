---
title: An export can no longer exhaust the server's memory through one record whose values repeat on many rows.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-export-record-output-bound
---
Before it is written, an export builds each record's output in memory. A long text repeated on
every row of a record with a long list, or a long parent chain repeated for every part of a
term, could grow to gigabytes for a single record. Each record's output is now measured before
it is built. A record larger than the new setting `DEDALO_EXPORT_RECORD_MAX_CHARS` (32 Mi
characters by default) stops the export with a message naming that record.
