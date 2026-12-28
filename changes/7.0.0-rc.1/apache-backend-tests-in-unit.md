---
title: A fresh production install on Apache no longer fails at the site step.
type: fixed
audience: admin
date: 2026-12-17
---
Every Apache instance runs its own web backend, `dedalo-web@<i>.service`. The installer tested that backend's configuration as root before its first start, and the test always failed: the configuration names the unit's runtime directory, which exists only while the unit runs. So every fresh Apache production install stopped at the site step, and `--refresh-units` refused to convert an earlier Apache install.

The backend now tests its configuration itself before every start (`ExecStartPre` in its drop-in), after systemd has made that directory. A failed test fails the start, as before. `--refresh-units` and the media-rules refresh test as root only a backend that is running. A stopped one tests the new configuration at its next start. The manual install no longer runs the test by hand before the first start ([Manual install](./install/manual_install.md)).
