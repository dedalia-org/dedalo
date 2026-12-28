---
title: A server process killed while it saved its settings no longer blocks the next saves.
type: fixed
audience: admin
date: 2026-12-24
---
If a process was killed at the moment it wrote `ts_state.json` (maintenance mode, notification, media access mode),
every later save failed for up to 30 seconds, and each one stopped the whole server for 5. The lock is now released with
the process that held it. When another live process is saving, the save waits half a second at most, then answers that
nothing was saved and to try again. The file `ts_state.json.lock` now stays beside `ts_state.json`; it is empty.
