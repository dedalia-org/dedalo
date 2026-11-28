---
title: A refused image file name now names the record that holds it with its section
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-28-media-stem-in-use-holder-section
---

When an image file name is refused because another record already uses it, the message now names that record as `section/id` (for example `rsc170/5`). It used to say "record 5 of this section", which was wrong when the record belongs to another section whose images share the same folder.
