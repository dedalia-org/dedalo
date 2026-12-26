---
title: A map whose drawn shapes were erased publishes the record's point again.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
A text field that publishes the shapes of its map (`get_geojson_data`) published an empty layer when every shape had
been erased, or when a map tag was inserted and nothing was drawn. It now publishes the record's own point, or nothing
when there is none, like the other map fields.
