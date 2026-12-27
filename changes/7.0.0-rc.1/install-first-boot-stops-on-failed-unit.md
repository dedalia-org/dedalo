---
title: A production install stops at once when the server fails to start.
type: fixed
audience: admin
date: 2026-12-25
---
When systemd had given up on the new server, the installer went on printing *waiting* for up to 45 minutes. It now ends the step at once, with systemd's result and the `journalctl` command that shows the cause. The same holds while it waits for the migrations, and for the public address when the engine or the web server has failed. See [Production](./install/production.md#host_first_boot-the-first-start).
