---
title: A Time Machine restore of a version whose roles point to a since-deleted record now works.
type: fixed
audience: user
date: 2026-12-12
---
Restoring an earlier version of a field with paired data (for example the roles of the people
linked in a portal) was refused with "The linked record … was deleted" when one of those roles
pointed to a record that has been deleted since. The field itself would have been restored; only
its paired data stopped it. The restore now puts the version back as it was recorded, the link to
the deleted record included, just as it already did for the field's own links. Remove that link,
or restore the deleted record from Time Machine, if you do not want to keep it.
