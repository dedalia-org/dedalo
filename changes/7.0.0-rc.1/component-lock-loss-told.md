---
title: An editor whose field was taken over by another user is told while still typing.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
With field locking on, the holder of a field could lose the lock, and the page ignored the server's answer that somebody else was editing it. Both users then wrote over each other. The page now shows the notice of the field in use when that answer arrives, at most 45 seconds later.
