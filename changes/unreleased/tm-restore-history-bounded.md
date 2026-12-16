---
title: Restoring a field from the Time Machine no longer stalls the server on a long multilingual history.
type: security
audience: admin
date: 2026-12-16
---
Restoring (or previewing the restore of) a translatable field that carries qualifiers read the field's whole history and compared every value with every older version, so a field with a few thousand saves in two languages could keep the server busy for many seconds per click, blocking every other user, and an editor could repeat it at will. The comparison now takes one pass over the history, it is only made when the restore actually brings qualifiers back, and the history it reads counts against the per-request work limit (`SERVER_REQUEST_WORK_UNITS`): a history past it is refused with a clear error instead of stalling the server.
