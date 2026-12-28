---
title: The PDF text extractor works again on PDFs without a language, and a media upload can no longer overwrite another language's transcription.
type: fixed
audience: user
date: 2026-12-11
wc: WC-2026-12-11-media-tool-lang-rule
---
The media tools took the language the browser or an AI agent sent as the language of the file. For a PDF field without languages the browser sends a neutral language code, so the PDF text extractor looked for a file that never exists and failed on every such PDF. Now the field's definition decides: a field without languages ignores any language sent, and a translatable field accepts only one of the installation's project languages (another is refused). A PDF uploaded in a named language now fills that language's transcription, never the one the user happens to be working in. An AI agent's upload result now also reports when the upload replaced existing transcription text (the previous text stays in Time Machine).
