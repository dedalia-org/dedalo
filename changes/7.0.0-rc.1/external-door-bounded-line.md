---
title: A flood of searches against an external catalogue (such as Zenon) can no longer pile up on the server; when the catalogue is busy, the search box says so.
type: fixed
audience: user
date: 2026-12-13
breaking: false
wc: WC-2026-12-13-external-door-bounded-line
---
Dédalo sends at most a few requests at once to an external catalogue (`DEDALO_EXTERNAL_MAX_CONCURRENCY`), and the rest wait their turn. That waiting line had no end: a run of long, distinct searches could keep thousands of requests waiting in the server's memory, and every user's record view that needed data from the same catalogue waited behind them. The line is now limited in length and in waiting time: past either, a search answers that the source is temporarily unavailable (the same notice as an outage, and it can be retried), and a record shows its external fields as unavailable instead of hanging the page. A user who closes the page leaves the line. A search whose request to the catalogue would be longer than 8 KiB — which a catalogue refuses anyway — is now refused at once as too large. Busy refusals are counted for administrators (`external_line_refusals` in the counters endpoint); see [the configuration reference](./administration/configuration/config.md).
