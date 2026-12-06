---
title: Publication API v2 resolves a relation on a non-unique column instead of refusing it
type: changed
audience: developer
date: 2026-12-06
wc: WC-2026-12-06-publication-api-v2-resolve-last-match-wins
---
A `resolve_relations` target of the form `table.column` on a column that is not alone a unique
index was refused with `400` (a column unique only together with `lang` passed as a key, and
could return several records for one id without a word). It is now answered: each id resolves to
one record, the last one that matches (the highest `section_id`), with all of its language rows.
When an id matched several records, the response carries a top-level `notices` array with a
`resolve.non_unique_match` entry naming the table, column, value, the number of matching records
and the record kept, and the server logs a warning. One response carries one notice per table,
column and value, at most 50 of them (then one `resolve.notices_suppressed` entry counting the
rest), values cut at 200 characters, each counted against the request's budget. Values that
differ only in case or accents on a column that ignores them are one value, so their last record
is the one returned. The answer is the same on every request, and every resolve query keeps its
row limit. The REST record list, single record and search carry `notices`, and so do the MCP
`search_records`, `get_record` and `fulltext_search` results. See
[querying](./diffusion/publication_api/v2/querying.md).
