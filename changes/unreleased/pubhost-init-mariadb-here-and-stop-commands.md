---
title: Publication-host init judges only its own server's MariaDB and shows every command a stop needs
type: fixed
audience: admin
date: 2026-12-01
---
On a server that `provision init` had already installed, a stopped or missing MariaDB could stop
a later run even when that MariaDB was not the one the APIs use. init now stops only when the
APIs' configuration reads MariaDB on this server, in one of two ways:

- through the distribution's own socket file, or, for API v1, through `localhost`, which API v1 reads
  as that socket;
- through an address of this machine, while a local MariaDB service is installed but stopped.

A configuration pointing at another machine, at a container's socket file or at a container's
published port is left alone.

When a run stops because something has to be done by hand first, it now prints the commands of
every item that blocks it. Before, an item that appeared only after one of your answers was named
but its commands were not shown.

When MariaDB does not answer at the end of a run, the command to start it now names the MariaDB
service this server actually has (for example `mysql`), not always `mariadb`.
