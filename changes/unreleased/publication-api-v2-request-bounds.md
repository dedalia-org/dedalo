---
title: Publication API v2 bounds what one request may read, and the MCP endpoint is bounded like /batch
type: security
audience: developer
date: 2026-11-30
breaking: true
wc: WC-2026-11-30-publication-api-v2-request-bounds
---
An anonymous caller could make one request read far more than any page needs: `limit=1000` over full transcriptions, or a `resolve_relations` target such as `{"rel":"big.flag"}` that matched a whole table per id. The published database is shared with the public website, so one client could exhaust the API's memory or its connections.

- One request (a `/batch` envelope or an MCP `POST` counts as one) may now read at most 20,000 rows and about 32 MB of data. Past either limit the answer is `413` with the problem type `response-too-large`, sent before the body is built. Ask for less with `fields`, a smaller `limit` or fewer resolve keys.
- A `table.column` resolve target must be `section_id` or a column with a unique index. Any other column is refused with `400`, and every resolve query now has a row limit.
- The MCP endpoint answers only `POST`. `GET` and `DELETE` return `405`: a `GET` used to open an event stream that never ended. A JSON-RPC batch may carry at most 20 messages and costs one rate-limit token per message. Its tool calls run one at a time, within the request timeout.

**Action:** if a client pages full transcriptions, select the columns it needs. A `table.column` resolve on a column without a unique index needs that index, or must resolve on `section_id`. See [the v2 security bounds](./diffusion/publication_api/v2/security.md) and [the MCP endpoint](./diffusion/publication_api/v2/mcp.md).
