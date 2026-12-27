---
title: The published-languages check now lists every spelling of a stray language value, and a sweep interrupted midway reports the rows it already removed.
type: fixed
audience: admin
date: 2026-12-11
---
The maintenance check of the languages published in a MariaDB publication target compared
language values the way the table does — ignoring case and trailing spaces — so a stray `LG-SPA`
or `lg-spa ` beside the genuine `lg-spa` was either hidden (and could never be swept) or the
genuine rows were reported as stray. Each exact spelling is now listed with its own row count,
on the same terms the sweep deletes by. And when a sweep fails partway through a large table, the
report now counts the rows already removed beside the error, instead of reporting none.
