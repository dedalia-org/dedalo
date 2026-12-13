---
title: Failed database backups made from the maintenance panel no longer leave their partial files behind forever.
type: fixed
audience: admin
date: 2026-12-11
---
When a database backup started from the maintenance panel fails, the partial dump is kept beside
the backups under a `.failed` name (or `.orphaned`, for a dump interrupted by a restart that could
not be completed) so you can look at it; it is never offered as a restore point. Nothing ever
removed these files, so a run of failures kept adding one partial dump each time — and when the
failure was a full disk, those files kept it full. Now the next panel backup removes the files
earlier failed backups left before it starts: the most recent failure's files stay until then, as
evidence. The nightly backup job already removes its own in the same way.
