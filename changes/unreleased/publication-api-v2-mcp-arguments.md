---
title: The MCP tools of the Publication API v2 accept empty arguments and refuse a wrong language code.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-mcp-arguments
---
An empty argument counts as not sent, as on the REST routes. A language code that is not of the form `lg-xxx` is refused; it used to return no results. `get_schema` without a table returns the short list of tables the manual describes: ask for one table to see its columns.
