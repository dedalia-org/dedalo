---
title: Object identification finds matches by date ranges and durations.
type: fixed
audience: user
date: 2026-12-24
breaking: false
wc: WC-2026-12-23-identify-answers-what-it-compared
---
A rule that compares dates looked only at a start date. On a field that stores a duration it found nothing, and on one that stores a range it missed records whose range began earlier and covered the date. Each kind of date is now searched in the form it is stored.
