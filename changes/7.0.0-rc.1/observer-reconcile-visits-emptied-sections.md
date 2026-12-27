---
title: The check of derived links also visits sections that nothing links any more.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A derived link left behind after the last reference to a whole section was removed was never seen by `scripts/observer_reconcile.ts`, which reported everything in order. Every section that declares the field is now visited.
