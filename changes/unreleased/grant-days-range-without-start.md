---
title: A grant period with only its end date no longer counts from 1970.
type: fixed
audience: user
date: 2026-12-24
wc: WC-2026-11-12-calculation-widget-port
---
The days of a period that held only its end date were counted from 1970, so the file showed about 18,000 days and
the maximum grant. It now counts 1 day, as a period with only its start date. A date without a year counts as
missing. Beside a complete period in the same field, a period with one date only is not counted.
