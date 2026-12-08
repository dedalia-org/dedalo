---
title: The retry queue no longer removes a record republished a moment before
type: fixed
audience: admin
date: 2026-11-30
---
Before removing a record from the public site, the retry queue checks that the record still should be removed. That check ran a moment before the removal and outside the lock that publication runs respect, so a record restored and republished in between was removed anyway. The check is now repeated while the removal holds that lock, immediately before anything is deleted. A record publishable again by then is left in place, and its pending removal is closed; if the check cannot be read, nothing is removed and the removal stays pending.
