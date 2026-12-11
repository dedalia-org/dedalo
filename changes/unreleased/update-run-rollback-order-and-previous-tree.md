---
title: A code update that failed after the swap can no longer be confirmed, or carried on, by the wrong tree.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-update-run-rollback-order-and-previous-tree
---
When an update run fails after it swapped the code, within one data model, it orders the
new tree out: `/health` turns red on it and the supervisor puts the previous tree back.
Two paths undid that. A later run that never swapped the code — one refused at its checks,
one that failed before the swap, an ontology-only run — or a run journal that could not be
read silently withdrew the order, so the failed tree went green at its next start and
confirmed itself. And when the supervisor put the previous tree back while a run was still
in its phases after the swap, the previous tree carried on the run: it applied the new
release's remaining database phases with the old code and could confirm the update. Now
every journal is read, and only a later run that swaps the code again, or your
`bun run update abort <note>`, withdraws an order. The previous tree ends such a run
instead — rolled back, or waiting for a database restore when a change of data model had
started — and a run is verified only on the tree it installed (`booted_is_target`, a new
check in the run's verification list). See [the update run](./administration/updates/index.md#when-a-phase-fails).
