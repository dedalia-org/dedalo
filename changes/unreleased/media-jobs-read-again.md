---
title: A video being processed no longer disappears from the versions panel.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc:
---
With several servers on one media folder, a status file read while it was being written hid that task from the
record's *Media versions* panel until the server restarted. A media task that is stopped, or an upload preview
whose browser has left, also gives its place in the conversion queue back, so it no longer delays other people.
