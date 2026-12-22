---
title: A value derived from other fields is no longer left stale when one of its updates fails during a save.
type: fixed
audience: user
date: 2026-12-20
breaking: false
---
When a save updates fields that are computed from other records (information widgets, mirrored
lists), an update that failed partway still counted as done, so a later step of the same save
that needed it again skipped it and the field kept its old value until a manual repair. A failed
update now counts as not done: it is logged, and a later step of the same save runs it again.
