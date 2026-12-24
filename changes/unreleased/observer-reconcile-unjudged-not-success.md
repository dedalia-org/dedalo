---
title: The observer reconcile no longer ends with success when it could not judge a list.
type: fixed
audience: admin
date: 2026-12-24
---
`scripts/observer_reconcile.ts` skipped a calculated list whose definition it refuses, and exited 0. It now names each one, writes a `not_swept` line for it with `--json`, and exits 1.
