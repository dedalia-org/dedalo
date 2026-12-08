---
title: Publication-host init checks the MariaDB socket again when it names it after Apply
type: fixed
audience: admin
date: 2026-12-01
---
If MariaDB stopped after `provision init` printed its report, the screen after "Apply these
changes?" still said the MariaDB socket file was "found on this server". init now looks at the
socket file again when it names it. If the file is gone, init says this run found it when it
started, that it is not there now, and that MariaDB is not running.

While MariaDB is not running, the plan also stops saying that init is the administrator of this
server's MariaDB. It says init will be, once MariaDB runs.
