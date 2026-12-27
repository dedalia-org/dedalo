---
title: An automatic code rollback that cannot land no longer blocks every later one.
type: fixed
audience: admin
date: 2026-12-20
breaking: false
---
The rollback service (`dedalo-code-rollback.sh`) marked its update as attempted before it
moved a single tree. A restore that then failed — a refused rename, a full disk — left
nothing at the install path and a record that stopped every later automatic rollback, so
the installation stayed down until someone stepped in.

The record now says attempted only once the previous version is back. A rollback that
fails while it moves the trees puts the failed tree back, keeps the backup whole beside it,
and leaves the update pending, so the watchdog retries on its next check. A rollback that
is stopped half-way, by a kill or a power cut, is picked up where it stopped by the next run.
