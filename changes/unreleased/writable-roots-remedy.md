---
title: A production instance that refuses to start because a path in `.env` is outside its writable roots now names the fix that works.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-writable-roots-remedy
---
When `MEDIA_PATH`, `DEDALO_BACKUP_DIR` or `SERVER_UNIX_SOCKET` was changed in `.env` to a folder
the service unit does not allow, the engine refused to start and told you to re-render the units.
The re-render reads the install's answers, not `.env`, so it put back the same folders and the next
start was refused again. The message now tells you to set the key back to the installed value, and
to mount other storage at that path if you need more space. For any other path it tells you to move
it under one of the allowed folders. The re-render command is named only when it fixes the problem:
when the units are older than the release you run. On units rendered before this release the message
cannot print the installed value: it says "the value the install wrote" and names the re-render,
which records the value so the next start prints it. The update's `host_units` check offers that
re-render too, so you can run it before anything goes wrong.
