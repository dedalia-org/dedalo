---
title: Update cache names the record when it skips a PDF transcription because the record is locked.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-12-24-media-tools-one-answer-shape
---
When another user or process was saving a record just as *Update cache* came to fill its empty PDF transcription, the transcription was skipped and the summary only counted it. The record is now listed with the run's errors, so the tool can be run again for it.
