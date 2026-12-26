---
title: A guided publication host install that stopped halfway can always be finished.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
When the web server file `init` was editing was changed by hand after the stop, every `--resume` refused, whatever you did. On a terminal, `init` now asks whether the file is right as it stands, tests it with the web server and keeps it. The refusal also gives the command that puts the backup back. See [the message explained](./install/publication_host_troubleshooting.md#init-refused-unfinished).
