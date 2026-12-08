---
title: Subtitles stored for the Subtitles tool can no longer carry executable markup
type: security
audience: user
date: 2026-11-27
breaking: false
wc: WC-2026-11-27-subtitles-store-sanitized
---
The Subtitles tool shows its text blocks as formatted text. Until now the server stored the
subtitles exactly as received, so a crafted request could save script or event-handler markup
that would run in the browser of anyone opening the tool. The server now cleans every subtitle
block on save, the same way it cleans a formatted text field: bold, italics, paragraphs and
links are kept, and anything executable is removed. This also applies when a value is restored
from the history. Ordinary subtitles are stored unchanged. Values saved before the update are
cleaned the next time they are saved or restored.
