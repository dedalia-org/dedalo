---
title: A text tag whose data holds a carriage return or a Unicode line or paragraph separator is now read as a tag everywhere.
type: fixed
audience: user
date: 2026-12-13
wc: WC-2026-11-30-tag-html-one-pass, WC-2026-12-11-diffusion-hop-target-frontier
---
A tag in a transcription or text field (an index, a person, a note, an image, a reference…) whose data held a carriage return or a Unicode line or paragraph separator (U+2028, U+2029) was shown as plain text in the editor and was ignored by the tag tools, the subtitles and the tag counts. A front-end reading the published text, though, would still treat it as a tag, so publication sent its record address out unchecked. Only a line break now ends a tag's data. Such a tag shows as a badge, is removed and counted like any other, and in publication passes the same check as every other tag: a link the user may not publish is sent without its address. Data whose record link a Unicode line or paragraph separator breaks apart cannot be read as a link, so publication sends it without its address.
