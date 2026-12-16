---
title: Replaying an interrupted update no longer clears a value saved later during a clock change.
type: fixed
audience: admin
date: 2026-12-16
wc: WC-2026-11-28-durable-observer-obligations
---
When the server stops before an automatic update has run, the next start runs it. If that update
empties a field, for example a milestone that depends on a person, it is skipped when someone has
saved the field since. The check compared clock times to the second. At the autumn clock change a
later save could look earlier and be emptied, and a save in the same second just before could look
later, so the field kept a value it should lose. The check now compares the order in which the
history entries were written.
