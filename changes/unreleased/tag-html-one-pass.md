---
title: Text tags hidden inside another tag's data can no longer add attributes to the rendered page.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-tag-html-one-pass
---
A transcription or text field could hold a tag written inside another tag's data. When the text
was shown in a list, in the Time Machine or on a published website, the inner tag broke out of the
outer one and could add an attribute such as a script handler to the page. Tags are now converted
in a single pass over the stored text, so a tag inside another tag's data stays plain data.
