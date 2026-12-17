---
title: An empty parameter in a public API request now means the same as leaving it out.
type: fixed
audience: admin
date: 2026-12-17
wc: WC-2026-12-17-publication-api-v2-empty-param-absent
---
In the public API v2, a request with an empty page size (`?limit=`, as a website search form sends when its page-size field is left blank) was read as `limit=0`, the count-only request, and answered "no results" for a query that matches rows. An empty `tag_id` on the indexation fragment asked for tag 0 and answered "not found" instead of the whole transcription. Any parameter sent empty, in a query string, in a batch's `params` or in an MCP tool call, now takes its default. See [querying](./diffusion/publication_api/v2/querying.md#parameter-overview).
