---
title: The publication API's per-request data budget now counts what a response really carries, and a batch stops inside the budget.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-publication-api-v2-batch-stops-inline, WC-2026-12-11-publication-api-v2-mcp-compact-text
---
The public API v2 refuses a request that would read more than 20,000 rows or about 32 MB, but several paths were charged far less than they sent: a related record shared by many rows, a resolved JSON column, the excerpts a search adds to its results and the framing of an agent (MCP) answer were weighed as a few bytes each, so one anonymous request could still build a response hundreds of times the budget. Each is now charged at the size it is sent, and a read that would cross the budget is refused before it is sent — including when the sub-queries of one `POST /batch` read at the same time. In a batch, a sub-query stopped by the budget, the statement cap or the time limit now answers its own error inside the `200` envelope, like any other failed sub-query, instead of turning the whole batch into an error; the batch path guard also judges the path the router really runs. Agent (MCP) answers are compact one-line JSON. Scanning a long audiovisual transcription full of unterminated annotation marks, and finding the pages of many text excerpts, now take time proportional to the text, not seconds per request; a failed schema lookup is retried once for all the requests waiting on it, not once per request.
