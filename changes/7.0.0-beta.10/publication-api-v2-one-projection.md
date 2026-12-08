---
title: Publication API reads always measure what they return
type: fixed
audience: developer
date: 2026-11-30
---
The Publication API measures every row read before sending it, and refuses it when it would exceed the request's budget. Several reads were measured against a different column list than they actually returned, so the check could be wrong. Whole-table reads now name their columns explicitly, and the size check uses exactly that list. A read that returns other columns than were measured fails instead of passing silently. The single-record reads behind `/fragments` and `/av-fragments` are now measured too. Two requests that used to fail with a 500 now succeed: `?fields=` naming a column twice, and fulltext search on a table that has its own `relevance` column (the score is answered under that name). A table republished with a column removed is served at once instead of failing. A newly added column appears within 30 seconds.
