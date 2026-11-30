---
title: Publication host init says that MariaDB is missing instead of asking six questions about it
type: fixed
audience: admin
date: 2026-11-30
---
On a server with no MariaDB, the guided install of a publication host asked for a socket file
it could not propose, a host, a port, the database names, an account and a password, and never
said that MariaDB was not installed. It now stops before its first question with *MariaDB is
not installed on this server* and the command that installs it (or the one that starts a
MariaDB that is stopped); `--questions` names it first and then lists what the run asks once
MariaDB is there. For a MariaDB on another machine, `--decide host.mariadb=elsewhere` goes on
to the questions about where it is
([`host.mariadb`](./install/publication_host_troubleshooting.md#init-host-mariadb)).

When the draft names no database, the question no longer points at publication targets that
may not exist: it says that a work system that publishes nowhere yet needs a new name, and
proposes one, `web_<entity>`.
