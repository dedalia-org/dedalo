---
title: A release build interrupted by a restart no longer blocks every later build in a container.
type: fixed
audience: admin
date: 2026-12-23
---
In a container the server always has the same process number, so the lock a dead build left behind looked alive. The lock now names the process itself, and the refusal says which file to delete if one is ever left.
