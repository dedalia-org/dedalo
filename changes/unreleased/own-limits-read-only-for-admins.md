---
title: An administrator can no longer change the restrictions on their own account.
type: security
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-10-28-own-user-record-read-floor
---
The record list and the four AI limits of a user are read-only on that user's own record.
This now holds for global administrators too: another administrator, or `root`, changes them,
or they are set on the profile.
