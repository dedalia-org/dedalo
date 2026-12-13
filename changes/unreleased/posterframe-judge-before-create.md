---
title: Creating an identifying image from a video no longer leaves empty records behind.
type: fixed
audience: user
date: 2026-12-11
wc: WC-2026-12-11-posterframe-judge-before-create
---
**Create identifying image** in the posterframe tool now checks the video before it creates anything: a video with no file or with sound only is refused without adding a record to the portal. If the frame cannot be extracted after the record was created, that record is removed again. The image always goes to the image component the portal declares in its ontology. The list of records that can receive the image only shows records you can read, and a video referenced by more than 1000 records is refused with a message instead of loading them all.
