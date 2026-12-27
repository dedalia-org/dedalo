---
title: Publication host: a database named for the public APIs may no longer be one of MariaDB's own schemas.
type: security
audience: admin
date: 2026-12-11
---
Before, a publication-host draft (or a hand edit of one) could name `mysql`,
`information_schema`, `performance_schema` or `sys` as a database for the public APIs, and
`provision init` granted the anonymous API account `SELECT` on it. The public API v2 then
served those tables, `mysql`'s account password hashes included. Every door that reads a
database name — the draft, the work system's panel, the statements init prints and the
grants it runs as the MariaDB administrator — now refuses those four names, in any case,
and says which schema was named. See
[when init asks for the account](./install/publication_host_one_machine.md#when-init-asks-for-the-account).
