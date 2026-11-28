---
title: Removing a very large number of records from the public site no longer fails.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-unpublish-delete-chunked
---
When the public-site check found tens of thousands of records that should no longer be
published in one table (for example after restoring a backup or unpublishing a large batch),
applying it failed every time and those records stayed online: the database refuses a single
removal that names more than about 65,000 records.

The removal now runs in batches of 500 records inside one transaction. The table is reported
cleaned only when every batch succeeded; if one batch fails, nothing is removed and the records
stay pending for the next attempt, as before.
