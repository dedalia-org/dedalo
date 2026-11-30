---
title: The guided publication-host install names the database and the account it created, and checks the account on every run.
type: fixed
audience: admin
date: 2026-11-30
---
After `provision init` created the public APIs' database and read-only MariaDB account, its
result line said only *done*. It now names them: which databases it created empty, which were
already there, the account, and what it may read. The last screen's check that the account can
only read now runs on every run, not only the one that created it: a later run reads the
account from the APIs' configuration files on the server.
