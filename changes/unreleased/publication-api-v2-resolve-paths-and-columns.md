---
title: The publication API resolves relation paths three levels deep as documented, and refuses a misspelled target column.
type: fixed
audience: developer
date: 2026-12-11
wc: WC-2026-12-11-publication-api-v2-resolve-paths-and-columns
---
A `resolve_relations` key with two dots (`eventos.documentos.image`) left the middle level as raw ids under a `200`. Every level of a path of up to three columns is now resolved — a level you did not name against the table of the same name, and the levels under an `auto` link column too — and a deeper path, or one with an empty segment, is a `400`. A `table.column` target naming a column that does not exist is a `400` (it was a logged server error), and a date column holding a Dédalo partial date (`1984-00-00`) is served as stored when named as a target or as the `column` of a text fragment (it was a server error).
