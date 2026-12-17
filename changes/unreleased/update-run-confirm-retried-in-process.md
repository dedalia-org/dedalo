---
title: A code update whose confirmation could not be written is retried at once, not left until the next restart.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
---
After a code update the new version confirms the update run when it starts. When that
confirmation could not be written (a full or read-only disk), the run stayed unconfirmed
for the whole life of the process: maintenance mode stayed ON for everyone, the online
migrations never started, and the supervisor could still roll a healthy, verified version
back. The server now keeps retrying the confirmation on its usual backoff until it lands
(or the server stops), then ends maintenance and starts the online migrations as usual.
