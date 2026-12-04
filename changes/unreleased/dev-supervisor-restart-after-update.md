---
title: A developer server restarts into the new code after a code update
type: fixed
audience: admin
date: 2026-12-04
---
A code update moves the running tree into `backups/code/…` and asks the server to restart. The `bun run dev` supervisor (and the `dev:server` / `start:supervised` loops) restarted it in the folder it was already in — now the backup — so the old code booted, found no `../private/.env` and stopped with exit 78 ("not installed"). The supervisors now restart by the install's path, so the new tree boots. A terminal that was open in the install folder during the update is in the backup too: `cd` back into the install before running `bun run dev` by hand.
