---
title: Publication API v2 reports version 2.2.0
type: changed
audience: developer
date: 2026-11-30
---
The Publication API changed what clients receive in this release: it added the `413` and `405` answers, and the processing time moved from `meta.response_time_ms` to the `X-Response-Time` header. It now reports version `2.2.0` in its index, in `/health`, in the MCP handshake and in its OpenAPI document. Before, it still reported `2.1.0`. The OpenAPI document also lists the `413` answer on every endpoint that reads records.
