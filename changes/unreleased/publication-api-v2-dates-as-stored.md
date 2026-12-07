---
title: Publication API v2 no longer fails on partial dates; dates are served as stored.
type: fixed
audience: developer
date: 2026-12-07
wc: WC-2026-12-07-publication-api-v2-dates-as-stored
---
A record whose date column held an imprecise date (`1984-00-00` for a year only, `1984-05-00` for a year and month) made the whole request fail with a 500: the record, any list containing it, every `/batch` sub-query touching it and relation resolution through it. Such dates are how Dédalo publishes year-only and month-only dates. They are now returned as stored. All date columns (`DATE`, `DATETIME`, `TIMESTAMP`) now come back as their stored text, `1947-03-17` or `1947-03-17 10:11:12`, instead of an ISO timestamp such as `1947-03-17T00:00:00.000Z`. See [Records and languages](./diffusion/publication_api/v2/records_and_languages.md).
