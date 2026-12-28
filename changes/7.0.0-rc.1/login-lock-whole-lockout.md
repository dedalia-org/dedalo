---
title: A login lock lasts its whole time, and leaves one entry in the activity log.
type: changed
audience: admin
date: 2026-12-23
breaking: false
---
When the lockout time (`LOGIN_LOCKOUT_SECONDS`) was longer than the counting window
(`LOGIN_ATTEMPT_WINDOW`), a lock ended with the window. It now lasts the whole lockout,
counted from the failure that reached the limit. Failures spread wider than one window
still never lock anybody.

The activity log now records **one** entry for each lock, at the first login it refuses,
naming what is locked (the account, the address, or both). The tries refused after that are
not recorded, so nobody can fill the log by retrying. Password-recovery requests and
confirmations follow the same rule.
