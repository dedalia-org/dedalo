---
title: Publication host: the hourly audit trail rotation survives a power cut, and a Bun upgrade reaches it.
type: fixed
audience: admin
date: 2026-12-11
---
The hourly rotation that seals the agent's audit trail now saves the trail's latest entries to
disk before it records what it is about to seal. Before this, a power cut at the wrong moment
could make the next run refuse the trail as rewritten, and every later run would refuse it
again. A rotation interrupted after the old file had been set aside also stopped every later
rotation. Both cases are now completed by the next run. `provision apply` now also refreshes
root's copy of the rotation program when only the instance's Bun changed.
