---
title: Retention windows on the activity log and the publication ledger now end exactly on time, whatever the database time zone.
type: fixed
audience: admin
date: 2026-11-30
---
The cutoff of the retention pass was compared as UTC wall-clock time against rows stamped in the database session's time zone. On a database whose time zone is west of UTC, audit rows and ledger rows were deleted up to that offset before their window ended. East of UTC, they were kept for longer. The cutoff is now converted to the same clock the rows are stamped in.
