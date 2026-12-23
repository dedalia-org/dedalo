---
title: The CSV import refuses a date or number it cannot read whole, instead of storing part of it.
type: fixed
audience: user
date: 2026-12-22
---
A date cell such as `200 BC` was stored as the year 200 AD, `1990 to 2000` as 1990, and a number cell such as `12 x 15` as 1215. The record was reported as updated, with no warning. These cells are now reported as malformed and the record keeps its previous value. Dates in the documented formats still import, and so do numbers with a sign, thousands separators, a currency symbol or a unit. If you imported columns with such free text before, check those records against the original file.
