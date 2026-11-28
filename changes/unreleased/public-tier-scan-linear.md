---
title: The public-site check stays fast on very large publication stores.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
---
The public-site check (Maintenance → reconcile, and the check after restoring a backup) slowed
down far faster than the number of published records grew: one table holding hundreds of
thousands of published records of one section could keep the check busy for hours.

The check now takes time in proportion to what it reads; 60,000 records of one section are
compared in well under a second. What it reports and removes is unchanged.
