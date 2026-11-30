---
title: Updating the cache or propagating a value over a whole section no longer loads every record into memory first.
type: fixed
audience: admin
date: 2026-11-30
---
"Update cache" and "Propagate component data" first read every matched record in full, with all
of its data, before changing anything. On a section with hundreds of thousands of records that
could exhaust the server's memory or time out, so the run never started. Both tools now select only
the record numbers and read each record when they reach it.
