---
title: An update run whose journal could not be written is retried, and closing a failed run says to restart the server.
type: fixed
audience: admin
date: 2026-12-23
---
- When the disk refuses the last write of the run's journal, the running server tries again instead of waiting for the next restart.
- After a run that needs a database restore is closed, `bun run update abort` tells you to restart the server: no migration ran while the run was open.
