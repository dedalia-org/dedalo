---
title: Date searches such as >=-200 or <=-200 (BC years) now filter instead of being ignored.
type: fixed
audience: user
date: 2026-12-20
wc: WC-2026-12-20-date-plain-text-explicit-parse
---
A date typed as text with a two-character comparison and a negative (BC) year, such as `>=-200` or `<=-200`, was not recognised and the date condition was silently left out, so the search returned unfiltered results. It now filters. A date comparison that cannot be read (for example `>=1936-13`, a month that does not exist) is now refused with a message instead of being ignored or narrowed to the year; this applies to the Time Machine date filter too. Text that is no date at all — an inventory number typed into the quick search, `==2004`, or `>5 items` — still adds no date condition, so the other fields' matches are kept.
