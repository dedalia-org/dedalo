---
title: A publication-host init stop for MariaDB names only the questions the next run really asks
type: fixed
audience: admin
date: 2026-12-01
---
When `provision init` stopped because MariaDB was not running, its "once these are done, init
asks about" line named questions the next run would not ask: one an earlier run's kept answer
settles (the web server include), and how API v1 reaches MariaDB, which the socket file of a
running MariaDB answers. On RHEL the report even recommended v1 over TCP and its SELinux switch,
which no later run asked. While MariaDB is missing, the report and that line now describe the
server as it will be once MariaDB runs, and leave out what an earlier run's kept answer settles.
