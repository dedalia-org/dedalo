---
title: Publication host: a guided install that stops in the middle of a step lists everything it changed.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When a step failed after its first change, for example the restart after init created the engine's
group, or a statement MariaDB refused after the database was created, that change was missing from
*to undo what this run changed*. It is now listed. A database or an account that init did not create
is never in the list ([exit codes](./install/publication_host_init.md#exit-codes-and-flags)).
