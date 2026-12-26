---
title: A text column can publish its HTML entities as they are stored.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-06-published-text-area-entities
---
`parse_tag_to_html` publishes the character of an entity such as `&nbsp;`. With the option
`entities: "stored"` the entity itself is published. The default does not change.
