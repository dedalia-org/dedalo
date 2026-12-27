---
title: Two servers sharing one media folder no longer cut off each other's editors from media files every hour.
type: fixed
audience: admin
date: 2026-12-13
breaking: false
---
The hourly session sweep removed every media access marker its own server had not issued. When two servers used the same media folder, for example a working server plus a separate publication scheduler, each sweep removed the other server's markers. Logged-in editors then saw missing images, audio, video and documents until they logged in again. Each server now removes only the markers it issued itself, plus markers older than the longest a session can last. Servers sharing a media folder should use the same `SESSION_ABSOLUTE_TTL_SECONDS`.
