---
title: The Publication API v2 measures the size of a whole batch answer.
type: changed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-response-size-unit
---
The results of one batch together may not pass the size limit of a response (about 32 MB): the result that does not fit is replaced by a `413` of its own, and the others are served. The manual now says how a batch runs: at most two queries at a time, all under the time limit of the one request, so slow queries belong in separate requests.
