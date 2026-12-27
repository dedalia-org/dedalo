---
title: The script that repairs related lists refuses a misspelled option, and finds lists it used to miss.
type: fixed
audience: admin
date: 2026-12-23
---
`scripts/observer_reconcile.ts --apply` with a misspelled option, or an option with no value, repaired the
whole installation instead of the part asked for. It now stops with exit code 2 and changes nothing.
`--apply --budget` compares the changes with the limit first, and applies nothing when they exceed it. A
missing list that comes only from an equivalent record is now found and repaired. See
[observers](./core/system/observers.md).
