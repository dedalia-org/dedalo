---
title: The Publication API v2 answers in time when its database does not.
type: fixed
audience: admin
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-deadline-and-shutdown
---
When the database is unreachable or all its connections are busy, a request now ends in a `504` at `REQUEST_TIMEOUT_MS`; before, the connection could simply be dropped. `/health` answers a `503` that names the database that does not reply. Stopping the service waits for the requests in progress, so allow it a stop time longer than `REQUEST_TIMEOUT_MS` plus 2 seconds.
