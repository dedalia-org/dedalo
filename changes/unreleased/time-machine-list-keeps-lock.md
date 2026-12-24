---
title: Seeing the latest changes of a record no longer frees the field you are editing.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-11-28-tm-bulk-label-read
---
With field locking on, the history lists of the inspector released the lock of the field being edited each time they loaded, also after every save. Another user could then open the same field, and the last one to save replaced the text of the other.
