---
title: Publication API v2 refuses an oversized page before reading it, and finds every indexed term of a fragment
type: fixed
audience: developer
date: 2026-11-30
wc: WC-2026-11-30-publication-api-v2-reads-bounded-before
---
- A page too large for one request was answered `413` only after the API had read the whole page into memory, so a few such requests could still exhaust the publication host. The API now asks the database how large the page is first and answers `413` without reading it. Each such check counts as one database statement in the request's statement budget.
- `/av-indexation-fragment` could miss terms of a fragment when many terms were indexed nearby, answer `413` for a fragment because of the size of unrelated indexation data, and never listed terms of publications that store ids as numbers. The match now runs in the database on one indexation entry with every key, and lists every matching term (up to 10).
