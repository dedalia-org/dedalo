---
title: One unreadable restore point no longer makes every restore point disappear.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
wc: WC-2026-12-20-update-status-restore-points-check
---
The code-update panel, the restore and delete actions and the automatic clean-up all read the list of restore points. If one restore point could not be read, or the backup folder could not be listed, the list came back empty, as if the installation had none. Now an unreadable restore point is left out and named in a new "restore points" line of the panel, the others are still listed, and an unreadable backup folder is reported instead of read as empty.
