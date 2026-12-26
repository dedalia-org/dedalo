---
title: The journal article import stores the volume, the issue and the date as the journal gives them.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-23-bibliography-issue-and-partial-date
---
The issue number was dropped, and a journal that writes `Volume 12` or `Número 12` got a piece of the word as its number. A date given only as a year was stored as the first of January. The volume and the issue now go to their own fields and are shown in the review list, and a year stays a year. A PDF that somebody adds to the record during the download is no longer replaced.

A saved HTML page and the bare `/oai` address of a journal are refused with a message that says what to give instead; before, the tool answered that it had found nothing.
