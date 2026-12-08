---
title: A guided publication-host install that did not finish keeps your answers for the next run
type: changed
audience: admin
date: 2026-11-30
---
When `provision init` stopped after you had confirmed its changes (a step failed, MariaDB refused
a statement, the web server did not come back after a reload), the next run asked you everything
again: the vhost edit you had confirmed by typing `yes`, the database names, *Apply these N
changes?*. It now keeps those answers until the instance converges, each with a fingerprint of
exactly what you answered, and uses one only while its question is unchanged, saying so in a
line (`kept from the run of <time>: …`). A changed change is asked again; a password or v1's
access code is never kept; `--yes` never uses a kept answer; `-- --abort` forgets them all
([details](./install/publication_host_init.md#a-run-that-did-not-finish-keeps-your-answers)).
