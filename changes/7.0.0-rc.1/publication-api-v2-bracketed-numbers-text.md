---
title: Published text such as `[1936]` stays text, in the Publication API v2 and in global tables.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-bracketed-numbers-text
---
The API used to guess from the look of each cell, so a supplied date such as `[1936]` could arrive as a list, without its brackets. Each publication now records the output format of every column, and the API follows it: `[1936]` in a text column stays text, and a list of numbers in a JSON column is a list. A text column that holds JSON is now always returned as text. Publish an element again to record its formats. Until then, numbers in brackets are returned as text and any other JSON is decoded, as before.

Global tables, such as a site's general search, used to rewrite such text when they copied it: `[1936.50]` was stored as `[1936.5]`, and joined with other columns it lost its brackets. They now copy, list and join text exactly as published, so a number held as text arrives in a list as `"123"`, not `123`. Global rows already published are corrected when you publish the element again.

When several publication elements fill one global table, the format of a column is decided over all of them, not by the element published last.
