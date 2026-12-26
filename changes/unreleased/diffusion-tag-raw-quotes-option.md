---
title: A published text can write single quotes as themselves in its tag data.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-06-published-text-area-entities
---
The data of a tag inside a published text writes `'` as `&#039;`. A public site that reads that
data as plain text can ask for the quote itself with `options: {"attribute_quotes": "raw"}` on the
`parse_tag_to_html` entry of the field. Every other special character stays encoded, and the
default does not change.
