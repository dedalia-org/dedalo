---
title: On an instance installed by hand, a start refused for a path outside the service's folders names a repair that works.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The refusal told you to run the installer's `--refresh-units` command, which refuses an instance it did not install. It now sends you to the `host_units` section of [Install by hand](./install/manual_install.md#manual-host_units).
