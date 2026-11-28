---
title: Opening a record whose text holds many unfinished tag marks no longer freezes the browser tab; the tags render as before.
type: fixed
audience: user
date: 2026-11-28
breaking: false
---
A text field holding a long run of tag openers that never close (for example many
`[index-a-1-data:` in one line) froze the browser tab of anyone who opened, listed or printed that
record, while the browser looked for the tags to draw; a translation in the browser was slowed the
same way, and so was **Assign speakers** in the transcription tool, which reads every speaker tag of
the text. The browser now finds the tags in milliseconds. Nothing visible changes: the same tags
are drawn, translated and printed as before.
