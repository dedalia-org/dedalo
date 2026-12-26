---
title: The command line the installer's Review shows keeps the database socket.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
With `--db-mode existing` and the usual socket directory (`/var/run/postgresql`), the *same as* command left `--db-socket` out, so a scripted repeat connected over TCP instead.
