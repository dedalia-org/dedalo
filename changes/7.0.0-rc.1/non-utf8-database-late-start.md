---
title: A database that is not UTF8 is now refused at boot even when it starts after the server.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
The server refuses to start on a database whose encoding is not UTF8 (an older install or a
restored database in `SQL_ASCII` or `LATIN1`), because it would serve search results and
saved text silently wrong. When the database was not yet answering at that moment — a host
reboot where the server starts before PostgreSQL — the server waited for it and then ran
its migrations and served it without asking again. It now asks again as soon as the
database answers, before any migration, and refuses it then
([Troubleshooting](./install/troubleshooting.md)).
