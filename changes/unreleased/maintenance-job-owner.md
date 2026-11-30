---
title: A background data-version update belongs to the user who started it
type: security
audience: admin
date: 2026-11-30
---
The background data-version update was started without an owner, and a job without an owner is open
to everyone. Once maintenance mode was switched off, any logged-in user could read its report or stop
it, rolling the update back. The job now belongs to the user who started it, and the server refuses
to start any maintenance job without an owner.
