---
title: A code version an update ordered out can no longer start a new update, nor request an image update.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-run-door-rollback-ordered
---
When an update run fails after the code swap, within one data model, it orders the new code
out and the supervisor puts the previous version back. Until then, the ordered-out code
could still start a new update run, or request an image update, and run its phases with the
failed code. Now both refuse with `rollback_ordered`, and the panel's update-run line shows
the same block. The previous version, once back, is not blocked. To keep the new code on
purpose, close the run with `bun run update abort <note>`. See
[the update run](./administration/updates/index.md#when-a-phase-fails).
