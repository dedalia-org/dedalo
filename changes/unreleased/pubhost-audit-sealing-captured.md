---
title: Publication host: a rotated audit segment can no longer be rewritten before it is sealed.
type: security
audience: admin
date: 2026-12-11
---
When the publication host's audit trail rotates, the month being sealed was set aside as a
file the agent account still owned and could write, until root sealed and chain-hashed it.
Root now records the exact bytes of the trail under the rotation lock, makes the set-aside
file root's and append-only before the lock is released, and refuses to seal anything that
no longer begins with those bytes: the file is kept as evidence and every later run fails
loudly in the timer's journal. Bytes added after the capture by a writer that bypassed the
append lock are sealed too, with a warning.
