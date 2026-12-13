---
title: The first boot of a database migrated from v6 no longer builds the time-machine indexes before it serves.
type: changed
audience: admin
date: 2026-12-13
breaking: false
---
A database migrated from v6 reached its first v7 boot with four time-machine and
activity indexes still to build, and the boot built them before it opened the socket:
every row of both tables read under a lock that holds writes, for many minutes on a
decade-scale time machine, with `/health` silent, so the service manager could take
the server for dead. The same four indexes are now built after the server serves, in
the background and without blocking writes, like every other large index build. The
boot log names each index as it starts and finishes; a restart in the middle only
restarts the index being built. Nothing needs doing: an installation that already has
the indexes is not affected. See
[the time-machine index build](./install/migrating_from_v6.md).
