---
title: A publication API batch with one malformed path now answers that query alone with an error.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-publication-api-v2-batch-stops-inline
---
In a `POST /batch` to the public API v2, a sub-query whose path could not be read as an address (for example `//[`) made the whole batch fail with an internal error, its valid sub-queries included. That sub-query now answers its own `400` inside the batch, and the others are served.
