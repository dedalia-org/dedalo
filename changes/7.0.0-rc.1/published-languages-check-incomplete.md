---
title: The published languages check says when it could not read everything.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
In *Maintenance → Check config*, the check of the published languages stayed green when a publication database could not be read, because it had found nothing wrong in the part it did read. It now shows what could not be read and that the check is not complete.
