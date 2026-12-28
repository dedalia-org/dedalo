---
title: Area dashboards count their activity in the database, so a long range no longer loads the whole audit log.
type: fixed
audience: user
date: 2026-12-11
---
The activity chart of an area dashboard (1 month to 1 year) read every activity row of the
range into the server and only then kept the sections of the area the user may read. It now
asks the database for the counts per day, section and user, for those sections only. The
chart shows the same numbers, including activity stored in the older list-shaped format.
