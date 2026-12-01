---
title: A publication-host init stop for MariaDB names only the questions the next run really asks
type: fixed
audience: admin
date: 2026-12-01
---
When `provision init` stopped because MariaDB was not running, its "once these are done, init
asks about" line named questions the next run would not ask: one an earlier run's kept answer
settles (the web server include), and how API v1 reaches MariaDB, which the socket file of a
running MariaDB answers. The line now leaves both out.
