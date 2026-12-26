---
title: --resume brings a live installation back after --refresh-units or an image update.
type: fixed
audience: admin
date: 2026-12-23
---
On a live installation, `--abort` takes the web part down and `--resume` puts it back. The resume was
refused, with the site already down, in two cases: on Production, after `--refresh-units` had applied
a raised upload limit or given an Apache instance its own backend; on Docker, after an image update.
On Docker the message also suggested going back to the old version, over a database the newer one may
have changed. Both resumes now complete: Production with the release `--refresh-units` ran from,
Docker with the version the image update installed, whose signature is checked again.
