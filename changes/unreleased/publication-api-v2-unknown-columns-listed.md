---
title: Publication API v2 unknown-column errors list every unknown name and the table's columns.
type: changed
audience: developer
date: 2026-12-07
wc: WC-2026-12-07-publication-api-v2-unknown-columns-listed
---
A request naming columns the table does not have in `fields`, `filter` or `sort` still answers `400`, but the problem now names all of them at once in `unknown_columns` and lists the table's real columns in `valid_columns`, so a stale column list can be fixed in one round trip. Inside `/batch` the failing sub-query carries the same members. See [Unknown columns](./diffusion/publication_api/v2/querying.md#unknown-columns).
