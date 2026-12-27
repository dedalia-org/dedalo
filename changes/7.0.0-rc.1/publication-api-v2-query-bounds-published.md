---
title: The Publication API v2 manual lists every limit that can refuse a request.
type: changed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-query-bounds-published
---
The number of filters, the length of lists, values and patterns, the fields in `sort` and the complexity of a search were already limited, and a request past a limit got a `400` nobody had announced. The [security page](./diffusion/publication_api/v2/security.md) now has them all in one table.
