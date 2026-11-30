---
title: A full disk at the start of a code update no longer blocks every later update until a restart.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
If the backup volume was full when a code update, a restore or a restore-point deletion started, the update lock could stay taken for the life of the server process, and every later attempt was refused as "already running". The note that names the lock holder is now written on a best-effort basis, and the lock is always released when the operation ends. See [Updates](./administration/updates/index.md).
