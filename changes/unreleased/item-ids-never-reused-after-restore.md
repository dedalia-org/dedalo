---
title: Recovering a record, or restoring an archive over it, no longer reuses the ids of deleted values.
type: fixed
audience: user
date: 2026-12-23
wc: WC-2026-12-16-tm-section-restore-undelete-scope-media-notice
---
Each value of a field has an id that ties it to its notes and ratings. Recovering a deleted record from an
older version, or restoring an archive over an existing record, brought back an older count of those ids,
so a new value could take the id of one deleted earlier. The count now never goes back.
