---
title: Opening a heavily referenced transcription no longer reads every referencing record.
type: fixed
audience: user
date: 2026-12-13
wc: WC-2026-12-13-related-feed-bounded
---
The persons list of a transcription (edit view and print view) read every record referencing it, however many there were, and a note marked many times in the text was looked up and listed once per mark. The persons list now reads at most one page of referencing records (the configured client search limit) and says so with a notice when there are more; each note is read and listed once. See [dd_component_text_area_api](./api/classes/dd_component_text_area_api.md). In the thesaurus tree, a term referenced as an equivalent by many others now looks up only the first 100 of them to show its icon.
