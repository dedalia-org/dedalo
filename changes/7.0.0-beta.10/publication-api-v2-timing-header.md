---
title: Publication API v2 reports its processing time only in the X-Response-Time header
type: changed
audience: developer
date: 2026-11-30
breaking: true
wc: WC-2026-11-30-publication-api-v2-timing-header
---
JSON responses no longer contain `meta.response_time_ms`. To add that one number, the API read, parsed and re-serialised every JSON response a second time; on a large page that meant hundreds of megabytes of extra copies. The same value is still sent in the `X-Response-Time` header, and the body is now exactly what the endpoint produced.

**Action:** a client that read `meta.response_time_ms` should read the `X-Response-Time` header instead. See [HTTP semantics](./diffusion/publication_api/v2/http_semantics.md).
