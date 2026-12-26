---
title: Paging through a Publication API v2 list no longer repeats or skips records.
type: fixed
audience: developer
date: 2026-12-23
wc: WC-2026-12-23-publication-api-v2-page-order
---
Records with the same value in the sort field could change places between pages. They now keep one order, by `section_id` and language.
