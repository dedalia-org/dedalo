---
title: Media jobs of several server instances sharing one processes directory no longer overwrite or interrupt each other.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-media-job-instance-owner-ids
---
Media job identifiers now carry the server instance and the user instead of the process id. Two containers sharing a processes directory both run as process 1, so before this they could overwrite each other's jobs, and each restart marked the other's running jobs as interrupted. A running job now refreshes its process file every minute, and only a file from another machine that has stopped refreshing for ten minutes is treated as abandoned. The activity tray now reads only your own recent jobs, and old finished job files are removed while the server runs, not only at start-up.
