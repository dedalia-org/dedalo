---
title: Records written by a command are indexed again for semantic search.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
With semantic search on, records written from the terminal kept the text they had before: an archive restore, `scripts/observer_reconcile.ts --apply`, and the other commands that repair records never told the search index. Each of them now queues what it writes, as a save in the application does. If you restored an archive or applied one of these repairs on an earlier beta, rebuild the semantic index of those sections once.
