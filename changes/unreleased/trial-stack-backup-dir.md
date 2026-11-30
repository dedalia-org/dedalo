---
title: On the trial Docker stack, the engine now sees the nightly database backups.
type: fixed
audience: admin
date: 2026-11-30
---
The trial stack's `backup` service wrote its dumps into the `backups` volume, but the engine looked for them in a different, empty directory. The maintenance panel therefore said no backup had ever been made, and every destructive maintenance action was refused for "no recent backup". The dump the image updater takes before an update was also out of reach of the restore door. The `dedalo` service of the trial stack now mounts the `backups` volume and reads its dumps from `/backups/db`, as the full stack already did. [Docker](./install/docker.md#restoring-a-database-dump-in-a-container) gains a recipe for restoring a dump inside the containers, and the manual rollback steps now point to it. Restart the stack with `ddc up -d` to pick up the change.
