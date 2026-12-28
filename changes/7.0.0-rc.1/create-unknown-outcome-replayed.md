---
title: Creating a record when the connection drops no longer risks a second record.
type: fixed
audience: user
date: 2026-12-11
wc: WC-2026-12-06-client-unknown-outcome-replay
---
When the answer to a "new record" click (a new section record, a duplicate, a new portal or
list element, a new thesaurus child, a note, a preset or a print layout) was lost on the way back,
a second click could create a second record. The second click now repeats the first request,
and the server answers with the record it already created — and says so: a notice tells you that
your earlier attempt (at what time) had already created a record, that nothing new was created,
and that repeating the action creates another. A portal or list field re-reads its current state
instead of showing the earlier answer, and an action that would fill the new record (a graph link,
a thesaurus drop, a preset, a print layout, a note, a frame) writes nothing into the earlier one,
which you may have edited since. An edit whose save had an unknown
outcome also now stays marked as unsaved until it is confirmed, even if the field is changed back.
