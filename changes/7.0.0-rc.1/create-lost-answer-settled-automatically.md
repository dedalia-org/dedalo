---
title: After a lost "new record" answer, Dédalo now finds out by itself whether the record was created.
type: changed
audience: user
date: 2026-12-13
wc: WC-2026-12-13-idempotency-probe
---
When the answer to a "new record" click was lost on the way back, Dédalo used to wait for your next
click at the same place to find out what had happened — so a deliberate "New" minutes later could
open the record the earlier attempt had made instead of creating one. Now it asks the server right
away, with no click, and tells you: either your earlier attempt did create a record (its answer had
been lost), or it created nothing and never will. From then on, a new click always creates a new
record. If you click again before that answer arrives, you still get the earlier record, with the
notice that says so. Also: saving a print layout in that situation no longer shows "✕ Error" beside
the notice, and declining a second time to replace your transcription with a run's result is no
longer reported as a transcription error, and is said in your language.
