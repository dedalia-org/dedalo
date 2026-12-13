---
title: A confirmed code update always runs its follow-up work, even when the disk refuses the last flush.
type: fixed
audience: admin
date: 2026-12-11
---
When a new code version starts, it confirms the update, then pushes the publication API and
prunes old restore points. If the disk refused to flush the backup folder right after the
confirmation was written, the start counted the confirmation as failed and retried it, found
it already confirmed, and skipped the push and the pruning until the next restart. Now the
confirmation counts once it is written: the push and the pruning run, and the missing flush
is logged (after a power cut the next start simply confirms again).
