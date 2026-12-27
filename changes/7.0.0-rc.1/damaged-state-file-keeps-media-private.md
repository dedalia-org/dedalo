---
title: A damaged or unreadable server state file no longer opens the media files.
type: security
audience: admin
date: 2026-12-23
breaking: false
---
The media access switch is kept in the server state file. When that file could not be read (for example after a restore run as root), the setting was lost and the engine went back to the one in the configuration, which can be more open. Media is now served as **private** until the superuser chooses again in **Media control**. Maintenance mode was already turned on in this case.
