---
title: The operational counters show whether the scheduled clean-up of old rows is failing.
type: added
audience: admin
date: 2026-12-24
breaking: false
---
A new `retention` gauge gives the number of failed clean-ups since the start, and the store and time of the last one. The
cause is in the server log. See [Metrics](./development/metrics.md).
