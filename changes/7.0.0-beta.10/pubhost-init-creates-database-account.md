---
title: Publication host: the guided install creates the MariaDB databases and the read-only account of the public APIs itself.
type: changed
audience: admin
date: 2026-11-30
---
On a publication server that runs its own MariaDB, `provision init` no longer prints
`CREATE DATABASE`, `CREATE USER` and `GRANT` statements for you to run in another terminal,
and no longer asks for the account's name and password. It creates each database the draft
names that is missing, creates the account `<entity>_ro` with a password it generates, gives
it `SELECT` on those databases and nothing else, checks the account by connecting as it, and
writes the password into the API configuration files. The password is never shown.

An account of that name that already exists, at any host part, keeps its password unless you
choose a new one and type `yes`. When MariaDB refuses init's statements (a password rule, for
example), the next run offers to go on by hand instead of sending them again. Where `root` is not let into MariaDB through its socket file, or MariaDB is on
another machine, init asks for the account as before and says why. See
[the database account of the public APIs](./install/publication_host_one_machine.md#the-database-account-of-the-public-apis).

The printed `CREATE DATABASE` statement now also names the collation
(`utf8mb4_unicode_ci`), the one the work system gives every table it publishes.
