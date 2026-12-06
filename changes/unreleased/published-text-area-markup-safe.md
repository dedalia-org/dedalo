---
title: Published text fields can no longer carry script to your public website.
type: security
audience: admin
date: 2026-12-06
wc: WC-2026-12-06-published-text-area-entities
---
When a text field (a transcription, a description) was published, every encoded character in it
was decoded first. An editor could therefore publish working markup to the public site: text such
as `&lt;img onerror=…&gt;` became a real element, and a quote inside a tag's data opened an event
attribute on the tag's image. The public site does not have Dédalo's own script protection, so a
visitor's browser ran it. Publication now leaves `&`, `<`, `>`, `"` and `'` encoded and decodes
everything else as before. Pages show the same text; a published value may now contain `&quot;`
or `&#039;` where it used to contain the plain character.
