---
title: Publication-host init lists everything you must do yourself, before and after the run
type: fixed
audience: admin
date: 2026-12-01
---
`provision init --questions` now ends with what init cannot do and does not ask, with the commands
to run. For example, the `setfacl` lines that let the web server reach the media directory. This
is the same list the run prints at its end.

When a run stops because MariaDB is not running, `systemctl start` is now listed under "needs your
action". Before, that command appeared only in the failure line.
