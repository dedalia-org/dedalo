---
title: A restore run as root no longer leaves settings the server cannot read.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
A restore started with `sudo` left the server's saved settings (`ts_state.json`) owned by root. The server then used the
values of `.env`, the media protection mode among them, and the next change saved in Maintenance erased the rest. The file
now keeps the owner of its folder, and a change is refused while the file cannot be read.
