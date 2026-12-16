---
title: The observer reconcile reports frozen mirrors and names the records it could not recompute.
type: fixed
audience: admin
date: 2026-12-16
---
`scripts/observer_reconcile.ts --apply`, the update run and the reconcile registry counted a
related-records list with more than 2,000 referencing records as clean, although it is never
written. They now report it as drifted with the `big_result` refusal. A record whose recompute fails
is now always named in the server log and in the closing summary, the update run's failure message
quotes the first records, and `--json` emits one `recompute_failed` record for each. The manual now
also says that the reconcile repairs the lists themselves only, and does not run the changes their
own observers would make.
