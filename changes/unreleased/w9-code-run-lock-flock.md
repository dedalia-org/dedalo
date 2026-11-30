---
title: An interrupted code update no longer blocks every later update and restore on a container install.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
The code-update lock used to name the process that took it, and a lock whose process was still alive was never taken over. In a container the server is process 1 after every start, so an update or restore interrupted by a container restart left a lock that looked alive forever: every later update and every restore — the way back — was refused as "already running". The lock is now held by the operating system and released the moment its holder stops, however it stops. Deleting a restore point also takes this lock now, so a point can no longer be deleted while a restore is using it; a restore re-checks its point just before putting it in place.
