---
title: Comparing records with thousands of values no longer stalls the server.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
Object identification compared every value of one record with every value of the other. A few records with thousands of dates or numbers could hold the server for many seconds. The work now grows with the number of values, it counts towards the limit of a request, and a run you cancel stops during its last step too, keeping the groups it found.
