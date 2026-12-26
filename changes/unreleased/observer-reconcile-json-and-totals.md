---
title: The observer repair command reports everything it counted, and `--json` prints only JSON.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The closing line of `scripts/observer_reconcile.ts` now also counts the records whose ancestor search index was missing or old, and the values stored on sections that do not declare the observer. With `--json --apply --budget` the second pass printed ordinary text into the JSON output; now every line is JSON, and a `pass` field says which pass printed it, and a record that needs only its index rewritten has its own line. The report of an update gives the same two counts.
