---
title: User activity no longer loses hours when the database is in another time zone.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-08-12-user-activity-full-history
---
The nightly activity statistics closed a day by the clock of `DEDALO_TIMEZONE`, while the activity log is stamped by the clock of the database server. With a database in UTC and an installation some hours to the east, the last hours of each day were never counted. The day is now closed by the clock that stamps the log, and the activity chart of a user reads up to that same day. To recover the hours already lost, rebuild the user statistics in *Maintenance → Database info*.
