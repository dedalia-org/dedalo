---
title: A map field can publish the first two coordinates of a shape instead of its representative point.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-11-13-geolocation-representative-point
---
Lines and areas are published as one representative point. A public site built on the earlier form
can keep it: `options: {"geometry": "coordinates"}` on the `get_geolocation_data` entry of the
field publishes the first two members of the shape's coordinates as they are stored. The default
does not change.
