---
title: Search excerpts of the Publication API mark the words that matched.
type: fixed
audience: developer
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-publication-api-v2-search-words-as-indexed
---
A search for `mar` marked the start of `Marta`, and a search for `malaga` found `Málaga` but marked nothing. Excerpts now mark whole words, whatever their accents. Searches in scripts with combining marks (Hindi, Tamil, pointed Hebrew) accept `word*`. Words joined by commas or slashes count one by one towards the 20 a search may have: a longer one, accepted before, is a `400`. See [Search and fragments](./diffusion/publication_api/v2/search_and_fragments.md#what-is-highlighted).
