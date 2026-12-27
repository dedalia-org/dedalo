---
title: Date searches with a time of day, and lists sorted by a duration, give the right answer.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-search-leaf-applied-or-refused
---
A search for a date with a time (`14:30` of a day) also found everything up to 14:29 of the next day. It now finds that minute, or that hour when only the hour is typed.

A list sorted by a duration (a date field that stores days, months and years) was not sorted at all. It is now sorted by length.
