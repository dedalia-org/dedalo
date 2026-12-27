---
title: A database reset or thesaurus import that waits too long for a lock is retried whatever language PostgreSQL uses for its messages.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The installer recognised a lock wait that ran out, and a deadlock, only when the database server wrote its messages in English. On a server set to another language the reset or the import failed at the first attempt instead of being tried again.
