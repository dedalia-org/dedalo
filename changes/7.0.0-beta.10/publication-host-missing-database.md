---
title: Publication host: a database that does not exist yet is said, with the statement that creates it; a failed API push says why.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
wc: WC-2026-11-30-publication-host-push-reason
---
Installing a publication host on a server whose MariaDB did not yet hold the database you named
ended in a first push of API v2 that failed with `publication_host.rejected` and no reason.

- **`provision init` asks MariaDB which of the named databases exist** (through its local
  socket; it does not ask you) and, with the statements that create the read-only account,
  prints `CREATE DATABASE IF NOT EXISTS … CHARACTER SET utf8mb4;` for each missing one. When it
  cannot ask, it prints that statement for every named database: it creates only what is
  missing. Init itself still creates no database and no account.
- **Its last screen checks the databases too**, connected as the read-only account: a database
  that is not there is said as that, with its statement.
- **The last screen no longer warns about the grant init itself printed.** It read
  `web\_museum` in MariaDB's answer as another database and printed a `REVOKE` that failed
  (`ERROR 1141`). When a grant really is too wide and is also the one the APIs read through,
  the narrow `GRANT` is now printed before the `REVOKE`. For `ALL PRIVILEGES` on a database
  the APIs read, the `REVOKE` comes with the `GRANT SELECT` that gives the read back, on the
  same line: following the screen never leaves the APIs without their read.
- **A failed push names its cause in the panel.** The Last push cell shows the host's reason
  and a sentence saying what to do. A release that started but could not read one of its
  databases is reported as that (`scratch_database_unreachable`), and the agent's journal names
  the database; the agent no longer reports the release's own rate limit (`HTTP 429`) in place
  of the answer that explains the failure. The database is named whatever its name: init and
  the agent now read a database name under one rule (letters, digits, `_`, `.`, `@`, `-`, at
  most 64 characters, MariaDB's limit), where the agent used to name only those without `.`,
  `@` or `-`.

See [API releases and push](install/publication_host_troubleshooting.md#api-releases-and-push).
