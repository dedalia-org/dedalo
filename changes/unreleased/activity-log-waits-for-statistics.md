---
title: The activity log is not shortened before the statistics are saved
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
With a limit set in `DEDALO_ACTIVITY_RETENTION_DAYS`, the first clean-up ran a minute before the first saving of the users' activity statistics, so activity nobody had summed yet was deleted for good and was missing from the user activity panel. Now a day is deleted only when every user's statistics of that day are saved; until then the server log says which day it waits for (`store_held`). If you have turned off `DEDALO_USER_STATS_SCHEDULER_ENABLED`, unsaved days are kept.
