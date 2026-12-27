---
title: Retrying pending deletions no longer runs twice beside a publication's own retry, and a publication runner now needs a database pool of at least 3.
type: fixed
audience: admin
date: 2026-12-11
breaking: true
wc: WC-2026-12-11-retry-drain-single-flight
---
Pressing *Retry* on the pending deletions (the diffusion tool or the *Diffusion engine & queue*
maintenance panel) while a publication was retrying the same queue attempted every record twice.
The explicit retry now waits its turn: when another retry is already running it does nothing and
says so ("a pending-deletion drain is already running"). One request retries at most 1000
records.

A publication runner retries the pending deletions when it starts, and that needs three database
connections at once, not two: with `DB_POOL_MAX=2` a run could be stopped as lost. A runner now
refuses to start below 3, naming the key — raise `DB_POOL_MAX` to at least 3 if you lowered it
(the default is 10). See [Database connection](./administration/configuration/config_db.md).
