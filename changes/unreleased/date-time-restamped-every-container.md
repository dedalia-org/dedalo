---
title: A date's sort value is now computed by the server for every part of the date, so a crafted save can no longer make a record sort first or match every date search.
type: fixed
audience: user
date: 2026-12-16
breaking: false
---
Every date field stores a hidden sort value for each part of a date (the start, the end, or the period), and lists and date-range searches use it. The server computed it only for one part of each date, so a save that sent a period together with a start and an end kept the sort values it was sent for the start and end. Such a record could sort first in every list and match every date-range search. The server now computes the sort value for every part of the date on each save and ignores any value sent with it. The data-model page and the date field page no longer tell integrators to send this value, and they name the milliseconds field correctly (`ms`).
