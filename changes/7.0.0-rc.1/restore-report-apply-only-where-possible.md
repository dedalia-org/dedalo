---
title: After a restore, the report offers a repair command only for checks that have one.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The report told you to run `scripts/reconcile.ts run <name> --apply` for every check it left to you, although some of them can never be applied that way. Those are now listed apart, each with where to correct it.
