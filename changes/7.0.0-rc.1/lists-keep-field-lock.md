---
title: Opening a list no longer frees the field you are editing.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-reads-release-no-lock, WC-2026-11-28-tm-bulk-label-read
---
With field locking on, every list you opened, in this window or in another one, released the lock of the field you were editing; the history lists of the inspector did it too, after each save. Another user could then open the same field, and the last one to save replaced the text of the other. A field is now freed when you leave it, or two and a half minutes after your browser stops answering.
