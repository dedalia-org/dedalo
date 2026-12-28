---
title: Deleting several user accounts at once ends each account's sessions as soon as that account is deleted, even if a later one fails.
type: security
audience: admin
date: 2026-12-13
---
Deleting user accounts used to end their sessions, media access and pending recovery
codes only once the whole request had finished. If one account in a multi-account delete
failed (a timeout, a conflict with another user's edit), the accounts already deleted kept
working sessions and their media access. Each account's access now ends the moment its own
deletion is saved, whichever tool deleted it, and an account whose deletion is cancelled
keeps its access.
