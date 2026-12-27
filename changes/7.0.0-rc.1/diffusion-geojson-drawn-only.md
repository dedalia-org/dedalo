---
title: A map column can publish drawn shapes only.
type: added
audience: admin
date: 2026-12-24
breaking: false
wc: WC-2026-12-24-diffusion-geojson-drawn-only
---
`get_geojson_data` publishes the latitude and longitude of a place that has no drawn shape. The new
option `point_fallback: "omit"` leaves those places out.
