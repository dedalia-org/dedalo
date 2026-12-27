---
title: A record list with `fields` includes the language of each row.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-api-v2-list-fields-keep-lang
---
On a table with languages, `fields=title` on a list, in a batch or from an agent returned rows that could not be told apart. They now carry `lang`, as a single record already did. See [Querying](./diffusion/publication_api/v2/querying.md).
