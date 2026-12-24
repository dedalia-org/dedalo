---
title: Publication host: a lost `chain.head` is reported, and never seals over an older segment.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When `chain.head`, the file that names the newest sealed audit segment, was deleted or restored from
an older backup, the hourly check could answer *intact*, and the next rotation replaced a sealed
segment with the current trail. The check now prints `BROKEN`, and no rotation runs until the file
is back. See [the operations guide](./install/publication_host_operations.md).
