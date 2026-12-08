---
title: A transcription with many unfinished tag marks no longer freezes the server; what every view shows is unchanged.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-077
---
A text field holding a long run of tag openers that never close (for example many
`[index-a-1-data:` in one line) could keep the server busy for seconds to minutes, and every other
user waited, whenever that text was processed: the tags statistics widget, the tag notes, deleting
a tag, the indexation grid, building subtitles, a machine translation, a publication, or saving the
text. These now take milliseconds. Nothing visible changes: the same tag marks are found,
rendered, protected and removed as before.
