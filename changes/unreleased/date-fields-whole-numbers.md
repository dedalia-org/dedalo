---
title: A date with a fractional or out-of-range field is refused when saved, instead of breaking every list sorted by that date.
type: fixed
audience: developer
date: 2026-12-13
wc: WC-2026-10-03-save-refuses-malformed-value-shape
---
The save accepted any date whose parts were objects, so a call through the API with a
fractional second or a year with twenty digits was stored, and every list sorted by that
date then failed for everyone. A date field (year, month, day, hour, minute, second,
millisecond) must now be a whole number, and the date must stay within about 280 million
years of year 0; otherwise the save is refused and nothing is written. The date picker
always sends whole numbers, so nothing changes for people entering dates. See
[component_date](./core/components/component_date.md).
