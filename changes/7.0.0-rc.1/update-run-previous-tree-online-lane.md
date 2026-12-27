---
title: When an update ends on the previous code version, that version runs its online migrations again.
type: fixed
audience: admin
date: 2026-12-11
---
While an update run owns a start of the server, the run itself starts the online database
migrations once it confirms. When the run instead ended on the previous code version — the
code swap did not land, or the supervisor put the previous version back — nothing started
them for the life of that process. Now they start there. They do not start when the run ends
waiting for a database restore: that database is left untouched until you restore it. See
[the update run](./administration/updates/index.md#when-a-phase-fails).
