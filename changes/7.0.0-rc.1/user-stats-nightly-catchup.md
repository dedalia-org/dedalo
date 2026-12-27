---
title: The user activity panel now shows each user's whole history on new installations too; the daily activity statistics are saved every night.
type: fixed
audience: admin
date: 2026-12-18
breaking: false
wc: WC-2026-08-12-user-activity-full-history
---
The activity panel of a user record shows the user's whole history from saved daily statistics,
plus the activity of the days not yet saved. Nothing saved those statistics: on a new installation
the panel showed only the last year, and on an upgraded one it got slower to open every day as the
unsaved days piled up.

Now every night at 03:00 in the installation's time zone (`DEDALO_TIMEZONE`), and once shortly
after the server starts, a background job saves each user's activity days up to yesterday. A day
is saved only once it is over on the database's clock, the one that dates the activity, whatever the
time zone of the installation or of the server. The rebuild of one user's statistics (Maintenance) uses the
same clock. The job runs on the maintenance
lane, one at a time, and can be stopped like any other job; the next one continues where it
stopped. Set `DEDALO_USER_STATS_SCHEDULER_ENABLED=false` on a copy of an installation that shares
its database, so the copy does not write the live installation's statistics.
