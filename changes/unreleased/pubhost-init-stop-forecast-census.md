---
title: The publication-host init stop lists every question the next run asks
type: fixed
audience: admin
date: 2026-12-01
---
When `provision init` stopped before its first question (for example, MariaDB not running), the
line *once these are done, init asks about* named only the decisions. The next run also asked
*Apply these N changes?* and the database names. The line now lists the next run's questions in
order: the decisions, the confirmation and each value you type. An answer kept from an earlier
run is left out, because the next run does not ask it.
