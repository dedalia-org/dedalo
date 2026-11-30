---
title: The Update code panel protects the right restore point after a restore.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
Restore points were ordered by their folder's modification time, which on an install from release archives is when the folder was built, not when it became a restore point. After a code restore followed by an update, the panel could protect the tree you had restored away from and offer the real rollback of the running code for deletion. Points are now ordered by the time of the swap that made them, and the tree the last update or restore replaced is always protected.
