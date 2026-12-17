---
title: Repeated columns in a request are read once, and several search and sort shapes that failed now run.
type: fixed
audience: developer
date: 2026-12-16
breaking: false
wc: WC-2026-12-16-client-column-identity, WC-2026-12-16-search-picker-date-index-mcp-bounds
---
- A read whose column list repeats one column (the same component, parent and mode, sent with a different view, label or spelling) now reads it **once**: the first copy wins and the sections the copies name are united. A column asked as `edit` in a read of many records answers `list` cells. See [request_config — Stage 1](./core/request_config.md#rqo-derived-narrowing-the-reverse-path-partial).
- A list sorted twice by one field (two languages, or the field itself and the same field through a portal) no longer fails with an internal error; nor does a sort through one portal on two of its fields for a user with project-scoped access.
- Typing text such as `#12`, `'98` or `(1936` in a picker whose search includes a date field no longer fails the whole search: the date field simply matches nothing. `-200` is read as the year 200 BCE.
- A search for records that are, or are not, indexed (`*` / `!*` on an indexation field) now works when the path does not name the section; it used to be ignored and match every record.
- Assistant (MCP) tools refuse an oversized request (too many sort or filter clauses, too deep) before any work, on both the local and the in-application connection.
