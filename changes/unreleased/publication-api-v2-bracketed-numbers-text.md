---
title: The Publication API v2 returns a cell as a list only when its column is published as JSON.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-bracketed-numbers-text
---
The API used to guess from the look of each cell, so a supplied date such as `[1936]` could arrive as a list, without its brackets. Each publication now records the output format of every column, and the API follows it: `[1936]` in a text column stays text, and a list of numbers in a JSON column is a list. A text column that holds JSON is now always returned as text. Publish an element again to record its formats. Until then, numbers in brackets are returned as text and any other JSON is decoded, as before.
