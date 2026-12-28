---
title: An automatic code rollback replaces the failed server process, not only its files.
type: fixed
audience: admin
date: 2026-12-23
breaking: true
---
When an updated server ran but its health check failed, the watchdog put the previous code back but only asked systemd to *start* the service. The service was already running, so nothing happened. The failed process served for another 30 seconds, or, when it had reported that it needs a person, until someone restarted it by hand. The rollback now restarts the service. **Action:** on a host installation run `--refresh-units` for each instance. On a host set up by hand, install `deploy/dedalo-ts-rollback.service` and `deploy/dedalo-code-rollback.sh` again, then run `systemctl daemon-reload`.
