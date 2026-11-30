---
title: The summed-dates widget counts years before 100 correctly.
type: fixed
audience: user
date: 2026-11-30
---
The widget that adds up date intervals treated years 1 to 99 as 1901 to 1999, so an interval
such as from year 99 to year 101 came out negative. Those years are now read as written.
