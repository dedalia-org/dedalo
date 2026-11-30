---
title: The guided install finds a MariaDB under another unit name, and remembers that MariaDB is elsewhere
type: fixed
audience: admin
date: 2026-11-30
---
The publication host's guided install stops before its first question when the server has no
MariaDB. It asked systemd for `mariadb.service` only, so a server whose unit has another name
(`mysqld.service`, `mysql.service`, an instance such as `mariadb@museum.service`) was told
that MariaDB is not installed. It now asks for every one of those names, and when one is
installed but stopped it names that unit in the command that starts it.

The answer `--decide host.mariadb=elsewhere` now says what it covers: a MariaDB on another
machine, in a container, or on a socket file or a port of its own. It is remembered from the
run you give it to, also when that run stops later for another reason, so the next run needs
no flag ([`host.mariadb`](./install/publication_host_troubleshooting.md#init-host-mariadb)).
