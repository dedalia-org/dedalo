---
title: Publication host: a lost audit trail is reported, not sealed as intact.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When the agent's current audit trail (`audit.jsonl`) was lost and created again empty, or replaced
by a restore, the hourly check still answered *intact*, and the next rotation sealed the gap as a
normal month. The check now prints `BROKEN` and fails the timer's unit, and the gap stays recorded in the sealed
segment. See [the operations guide](./install/publication_host_operations.md).
