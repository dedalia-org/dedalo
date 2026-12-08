---
title: A bibliography acquisition and a Zotero or MARC21 import of the same publication at the same time no longer create two records.
type: fixed
audience: user
date: 2026-11-28
breaking: false
---
When the bibliography acquisition tool created a publication while a Zotero or MARC21 import
carrying the same Code was running, the two did not wait for each other: both could find no
record and both create one, leaving two publications with one Code (and every later import of
that Code refused as ambiguous). The acquisition now waits for any import writing the same Code,
and the import for any acquisition, so the second one finds the record the first created.
The same holds for a new Series: an acquisition and a Zotero import whose container title names
the same Series wait for each other, so the Series is created once.
