---
title: “Similar records” searches the sections configured for comparison.
type: fixed
audience: developer
date: 2026-12-18
wc: WC-2026-12-18-rag-compare-scope-option
---
The `similar_to` and `similar_objects` actions always searched the seed record's own section, and the `compare_scope` configured for the section had no effect. They now use it, and a request can name its own sections with the new `compare_scope` option. See the [API reference](./api/classes/dd_rag_api.md).
