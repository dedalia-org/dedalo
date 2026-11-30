---
title: A badly configured reverse-search observer is now reported by name instead of failing every save.
type: fixed
audience: developer
date: 2026-11-30
wc: WC-2026-11-30-inverse-search-shape-refusal
---
A component that mirrors the records pointing at it can name the sections to search and seed
fields. When the section list was a single string instead of a list, every recompute failed and
stopped the repair sweep. A seed field that was not a list was ignored without notice. Both shapes
are now refused when the configuration is read, under the reason `inverse_search_malformed`.
