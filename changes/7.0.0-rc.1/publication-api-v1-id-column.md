---
title: The publication API v1 accepts the column `id` on databases published by v7.
type: fixed
audience: admin
date: 2026-12-26
breaking: false
wc: WC-2026-12-26-publication-api-v1-id-and-order
---
Websites made for v6 databases ask for the column `id`, which the tables created by v7 do not have. Those requests failed: in numismatic websites the date filters of the catalogue, the map and the analysis pages showed 0 to 0. The API now reads `section_id` in its place, in `ar_fields`, `sql_filter`, `group`, `order` and `sql_fullselect`, so these websites need no change. Tables that have `id` are read as before.
