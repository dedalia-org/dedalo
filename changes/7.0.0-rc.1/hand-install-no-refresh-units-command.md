---
title: An update no longer offers a hand-made installation a command that cannot work.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
After an update that changed the systemd files, an installation made by hand was told to run the installer's `--refresh-units` command. That command needs the installer's own record and always refused. The update now lists the files that differ, and you write them again from the manual. See [Install by hand](./install/manual_install.md).
