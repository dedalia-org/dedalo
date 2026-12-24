---
title: A job deadline of more than 24 days no longer stops every job at once
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---

A `DEDALO_JOB_DEADLINE_*` value above 2147483 seconds stopped each job of that lane as soon as it started. Such a value is now respected.
