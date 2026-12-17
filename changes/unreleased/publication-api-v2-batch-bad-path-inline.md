---
title: A publication API batch with one malformed or slow query now answers that query alone with an error.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-publication-api-v2-batch-stops-inline
---
In a `POST /batch` to the public API v2, a sub-query whose path could not be read as an address (for example `//[`) made the whole batch fail with an internal error, its valid sub-queries included. That sub-query now answers its own `400` inside the batch, and the others are served.

A sub-query still running when the request's time limit (`REQUEST_TIMEOUT_MS`) passes is now answered `504` inside the batch, as documented, and the batch keeps the results of the sub-queries that finished; before, the whole batch usually failed with `504` and those results were lost. A sub-query path that, once its `.` segments are resolved, starts with `//` (such as `/.//x/health`) is now refused with its own `400`; before, it could run one of the endpoints a batch excludes.
