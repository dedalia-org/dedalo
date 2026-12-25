---
title: Restoring a whole record from its history keeps what it replaced.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-11-22-tm-recover-consumes-deleted-listing
---
When an earlier version of a whole record was restored over the current one, a value that was not in
the history (one that came with an import or a migration, for example) was lost. The Time Machine now
first saves the record as it was, so the restore can always be undone.
