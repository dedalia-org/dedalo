---
title: provision init no longer refuses the run when you answer skip to web.logs, and suggests log names that are rotated.
type: fixed
audience: admin
date: 2026-11-28
---
In the home layout, when the virtual host wrote its logs under the site's home, `provision init`
offered `skip` for `web.logs` but treated the item as required. Answering `skip` then refused the
whole run: *skipping leaves required items undone: web.logs, init.keep_ref*.

Now `skip` keeps the logs where they are and the run goes on, unless the web server unit is
sandboxed with `ProtectHome=`. In that case the server cannot start with such a log, and init
offers only the manual move. Moving the logs is still recommended: root opens them in a
directory the site account controls.

The suggested targets also changed. Init used to keep Apache's `error_log` and `access_log`
names, which `/etc/logrotate.d/dedalo_<instance>_web` never rotates, because it matches `*.log`
only. It now suggests `error.log` and `access.log`. Two logs are never moved to the same file.
A log already in the site's directory under a name that is not rotated is no longer reported as
right.
A log destination that is not a file (a pipe, `syslog:`) is listed and left as it is, never
offered as a move.
