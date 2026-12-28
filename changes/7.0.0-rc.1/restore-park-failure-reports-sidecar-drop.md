---
title: A restore that cannot park the current database now says whether the restored copy was really removed.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
When `scripts/restore.ts` could not rename the current database aside (a connection
appeared after the check), it removed the restored copy and always reported
"sidecar dropped", even when that removal failed. A full restored copy could stay on
the disk without anyone being told, and a rerun would add a second one. The message
and the `sidecar_dropped` field now report the real result. When the copy is still
there, the message names it so that you can drop it by hand.
