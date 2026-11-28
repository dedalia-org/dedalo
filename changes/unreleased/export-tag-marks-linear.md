---
title: Exporting a text with many unfinished tag marks no longer freezes the server; the exported cells are unchanged.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-13-export-tag-marks-plain-text
---
When an export reached a text field holding many tag openers that never close (for example a
long run of `[index-a-1-data:`), removing the tag marks from that cell could keep the server
busy for minutes, and every other user waited. The same cells now export in milliseconds. What
an export writes is unchanged: the same tag marks are removed and the rest of the text is kept as
stored.
