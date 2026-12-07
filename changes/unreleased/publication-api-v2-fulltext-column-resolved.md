---
title: Publication API v2 search and text fragments find the table's text column instead of assuming `transcription`.
type: fixed
audience: developer
date: 2026-12-07
wc: WC-2026-12-07-publication-api-v2-fulltext-column-resolved
---
A search or text-fragments request without `column` no longer assumes a column named `transcription` — real publications name it by ontology tipo (`rsc36`) — and so no longer answers a `400` about a column the caller never sent. The table decides: its configured transcription column, else its only FULLTEXT-indexed column; a table with several answers `400` listing them in `fulltext_columns`, one with none answers `422 fulltext-not-configured`. `GET /tables/{table}` now marks each column `fulltext: true|false`. See [Which column](./diffusion/publication_api/v2/search_and_fragments.md#which-column).
