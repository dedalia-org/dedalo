---
title: Progress streams no longer drop or garble updates, and record links open the right place.
type: fixed
audience: user
date: 2026-12-06
---
Long-running jobs (publication, imports, updates) report their progress as a stream. An update
that arrived split across two network reads could be lost or shown with broken accented
characters, and the last update could be missed when the server closed the stream; every update
now arrives whole. The job tray's "open record" link now opens the record in edit mode on the
current page. An IRI shown in a list opens only when it is a web or mail address; anything else
is shown as plain text.
