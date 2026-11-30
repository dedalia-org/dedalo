---
title: A failing media or tree backup no longer fills the backup volume with partial copies, and two runs into one destination no longer collide.
type: fixed
audience: admin
date: 2026-11-30
---
`dedalo-tree-backup.sh` builds each generation under an `.incomplete_<stamp>` name and keeps that tree when the copy fails. Before, every failed night added another partial tree and none was ever removed. Now each run removes the earlier `.incomplete_` trees before it copies, so at most one, the newest failure's, remains. Finished generations, `latest` and anything else you keep in the destination are never touched. A run now also holds a lock on its destination: a second run started against the same `--dest` while one is still copying, for example by hand during the nightly job, stops with an error and copies nothing, instead of deleting the running copy's tree. The lock is a `.tree-backup.lock.d` directory holding the run's pid, taken by every run; where the host has `flock`, the run also holds `.tree-backup.lock`. A run started by another user, such as the root nightly job, counts as running even though your account cannot signal it. A lock left by a run that crashed is taken over by the next run, and only one of two runs that start together gets it. If a run refuses and names a lock that no running backup holds, remove that lock by hand.
