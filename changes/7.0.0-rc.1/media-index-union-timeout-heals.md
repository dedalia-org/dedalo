---
title: A published record whose media marker waited too long for the marker store's lock is now restored by the next media-index reconcile.
type: fixed
audience: admin
date: 2026-12-11
---
When two publications on different databases updated the media marker store at once and one
waited past its bound, that record's media stayed private even after the periodic media-index
reconcile ran: the wait skipped the marker the reconcile reads. That marker is now always written,
so the next reconcile makes the media public. A media-index rebuild that cannot read a marker
directory now names the table and says the details are in the server log.
