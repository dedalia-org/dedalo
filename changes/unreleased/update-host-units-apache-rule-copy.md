---
title: After an update, an Apache instance is told when the media rules it serves are out of date.
type: fixed
audience: admin
date: 2026-12-11
---
Apache now serves a root-owned copy of the media rules, as nginx already did, and an update
rewrites only the engine's own files. The update's `host_units` check read only nginx's copies,
so on Apache it called the media gate current while Apache kept serving the old rules. It now
reads the Apache copy too and, when it is older than the rules the release generated, names it
and offers the instance's `--refresh-units` command. See
[Re-rendering the units](./install/multi_instance.md#re-rendering-the-units).
