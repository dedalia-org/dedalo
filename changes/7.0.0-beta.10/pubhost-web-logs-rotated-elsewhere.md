---
title: Publication host init no longer asks to move logs the distribution already rotates on Debian and Ubuntu, and no longer creates an empty log directory
type: fixed
audience: admin
date: 2026-11-30
---
On Debian and Ubuntu with Apache, the guided install of a publication host asked to *move the
vhost logs* on its first run, saying that nothing rotated them. A stock virtual host there
writes its logs as `${APACHE_LOG_DIR}/<domain>_error.log`, and init compared that text, variable
included, with the distribution's rotation (`/var/log/apache2/*.log`). It now reads the variable
from `/etc/apache2/envvars` (or from a `Define`), sees that `/etc/logrotate.d/apache2` covers
the file, and says so as a fact. A variable it cannot resolve is listed as *where this leads is
not known* instead of *not rotated*.

When every log file the virtual host names is rotated by another rotation, or it names none of
its own, `provision apply` no longer creates the site's log directory
(`/var/log/apache2/<domain>/`) and its `/etc/logrotate.d/dedalo_<instance>_web` file: both
stayed empty on every stock host. init records what it read as `"web_logs": "elsewhere"` in the
declaration's `site` block. On a host installed before, the next run of init proposes that
change and `apply` removes the rotation file it wrote; the empty directory is left in place
([`web.logs`](./install/publication_host_troubleshooting.md#init-web-logs)).
