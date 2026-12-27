---
title: Reverting a bulk process reports what you may not write, and records your address
type: fixed
audience: admin
date: 2026-12-23
---

When a bulk revert would bring back a deleted record holding a field your profile only lets you read, the report now counts it as out of your permissions. It was shown as a failure of the engine. The records a revert deletes are logged in Activity with the address of the person who ran it, instead of "unknown". A restore over a very long history is refused before that history is read, not after.
