---
title: A server that starts while its database is unreachable, or on a Dédalo v6 database, no longer migrates it or reports a false red.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-boot-unread-data-version
---
At every start the server reads the database's data version before it changes anything.
Two cases went wrong. A database restored from a Dédalo v6 dump that never went through the
v6 → v7 migration stores that version where v7 does not look, so the read failed, and the
server applied its v7 migrations to the v6 database anyway, with `/health` green. It now
reads the v6 version, refuses to touch the database, and `/health` says the database must
first be migrated on v6 ([Migrating from v6](./install/migrating_from_v6.md)). And a server
that started while PostgreSQL was still starting or restarting could stay red, flagged as
needing a person, after the database came back — and could tell you to restore a database
backup after a code update. Now it waits about two minutes for the database and, if it
still does not answer, exits so its supervisor (systemd or Docker) starts it again; nothing
is migrated or recorded in between. A code update's confirmation that could not be written
to disk is also retried instead of being given up after one try.
