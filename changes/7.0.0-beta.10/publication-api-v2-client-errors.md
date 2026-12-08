---
title: Publication API v2 answers client mistakes as 400, and lists only the thesaurus terms that index a fragment
type: fixed
audience: developer
date: 2026-11-30
wc: WC-2026-11-30-publication-api-v2-request-bounds
---
- `?lang=` on the record list of a table with no `lang` column now returns the documented `400`. It used to be a logged `500`, and the MCP `search_records` and `count_records` tools returned the database's raw error text.
- A database or other unexpected error in an MCP tool now reads `Error: An unexpected error occurred` and is logged on the server, as on the REST endpoints. A deliberate error, such as a validation failure or an unknown table, still names the problem.
- A full-text search whose `q` contains a word longer than 64 characters (a URL, a DOI) now returns its results. Before, it answered `400` whenever rows matched. The long word is simply not highlighted.
- A malformed percent-escape in a path (for example `/db/tables/%E0`) is a `400`, not a `500`.
- `/av-indexation-fragment` lists a thesaurus term only when one of its locators carries the requested `section_id`, `component_tipo` and `tag_id` together, and the `section_tipo` when one is given. Before, it could list terms that index other passages.
- Reading records, searching and fragments no longer count the whole table first. A very large table answered `504` on every one of those routes, although the read itself was fast.
