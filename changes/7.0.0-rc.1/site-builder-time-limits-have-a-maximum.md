---
title: A site builder time limit too long for a timer is refused.
type: fixed
audience: admin
date: 2026-12-23
---
A value over 2147483647 milliseconds (about 24 days) in `limits.*_timeout_ms` made every run end at once
as timed out. `provision` and the service now refuse it and name the maximum. If you wrote a very large
number to mean "no limit", replace it before you update.
