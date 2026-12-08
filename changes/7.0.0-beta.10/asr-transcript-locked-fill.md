---
title: A server transcription no longer replaces a transcript someone saves at the same moment.
type: fixed
audience: user
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-asr-transcript-locked-fill
---
A server-side automatic transcription writes its result only into an empty transcription
field. It checked the field first and wrote it later, so a transcript someone saved in that
language in between was replaced by the machine text.

The write now waits for any edit in progress on the record and checks the field as it
stands: a transcript saved meanwhile is kept, and the job reports that it skipped the save.

The check also looks at the language the transcript is actually stored in: on a field that is
not translatable, an existing transcript is now kept whatever language the job ran in.
