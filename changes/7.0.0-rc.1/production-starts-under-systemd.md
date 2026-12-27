---
title: A production installation starts under systemd again
type: fixed
audience: admin
date: 2026-12-25
---
A new production installation did not start: the service stopped with `EPERM: operation not permitted, mkdir '…/private/processes'`. The systemd units refuse to a service any folder mode with the setgid bit, and Dédalo asked for one. It now makes the folder without it and goes on; the log says `directory_mode_not_kept` once. Docker was not affected.

One case needs a step of yours: several instances that run as **different users** and share one processes folder. Make that folder before the first start, with their common group: `install -d -g <group> -m 2770 <folder>`.
