---
title: Shifting all timecodes no longer undoes a transcription edit saved at the same moment.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-tool-tc-locked-rewrite
---
The timecode tool rewrites every paragraph of a transcription language at once. It read the
text first and wrote it back later, so an edit someone else (or an autosave) stored in between
was silently lost, and the change history showed it as made by the timecode tool.

The tool now waits for any edit in progress on the record, reads the text as it stands, and
shifts the timecodes of that text — the other edit is kept and shifted too. If the record is
deleted while the tool runs, it reports the record as not found and writes nothing.
