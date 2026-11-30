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

A restored record's own calculated lists (such as a term's list of the records indexed with it)
are also recalculated from the current data, instead of keeping the copy the archive was taken
with. And a save that lands on a record while the restore is overwriting it is no longer missed.

When a restore overwrites a record, its calculated lists keep their current values until they
are recalculated, so a record that left such a list is now also removed from the fields that
depend on that list.
