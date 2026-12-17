---
title: The installer's Review shows the SQL it feeds to the database, and the digest you approve covers it.
type: security
audience: admin
date: 2026-12-17
---
The database steps of a host install (create the role and the database, drop them on an undo) feed their SQL to `psql` on its standard input. The Review listed only the `psql` command line, so the statements themselves were neither shown nor covered by the digest you approve: what ran could differ from what you read. The Review now shows each step's SQL under its command, the approved digest covers it, and a changed statement changes the digest. Secrets fed the same way are still never shown — only their names.
