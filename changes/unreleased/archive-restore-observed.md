---
title: Restoring an archive now updates the records that depend on the restored ones.
type: fixed
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-archive-restore-observed
---
Some fields are calculated from other records — for example a term that lists the records
indexed with it. After an archive restore, those fields in records outside the archive kept
their old values until someone ran the observer reconciliation by hand. A restore now
recalculates them, as restoring a record from its history already did.
