---
title: Printed transcriptions render a note as rich text only when its field is a rich-text field.
type: security
audience: user
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-note-render-class
---
The transcription print view showed every note body as HTML, so a note section whose body field is plain text could put markup into the printed page. The server now says, field by field, whether a note's field is rich text; the print view renders markup only for those and shows everything else as text.
