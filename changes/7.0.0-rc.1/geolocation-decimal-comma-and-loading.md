---
title: Typed coordinates are read whole, or refused, and are kept while the map loads.
type: fixed
audience: user
date: 2026-12-24
breaking: false
---
A coordinate typed with a decimal comma (41,3874) was stored as 41 while the field went on showing the full value. Latitude, longitude, zoom and altitude now accept a comma or a point, and the field shows the value that will be stored. Text that is not a number, or a latitude or longitude out of range, is marked as an error and is not taken. A coordinate typed before the map finished loading is no longer replaced by the stored one, and after a refused save the Save button works again.
