---
title: A search with an absurdly long value is refused instead of stalling the server.
type: security
audience: developer
date: 2026-12-05
wc: WC-2026-12-05-search-value-bounds
---
A single search value of a few megabytes, or a long run of spaces, could keep the server busy for
minutes before any query ran, so one request slowed every user down. A search value is now at
most 64 KB, a word-split text search at most 256 words, and a number search holds a single `!=`.
Longer requests are refused with `search.invalid_sqo` (or `request.invalid_rqo` at the API
schema). Ordinary searches give exactly the same results as before.
