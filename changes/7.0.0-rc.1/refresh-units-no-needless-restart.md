---
title: A refused `--refresh-units` no longer restarts a working Apache backend.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
The backend was restarted, and its requests cut, even when the command stopped before touching it. It is now restarted only when its reload or restart had been tried.
