---
title: `bun run update status` stops asking for a command that was already run
type: fixed
audience: admin
date: 2026-12-27
---
After an update, `status` prints the root command that renders the systemd units again. It went on printing it after the command had been run, because it only read the record of the finished update. It now looks at the units on the host too, and says "done since the run" when they are this release's.
