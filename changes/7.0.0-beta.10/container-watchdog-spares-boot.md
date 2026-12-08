---
title: On a Docker install, the engine's healthcheck no longer restarts the container during a slow start after a restart or a reboot.
type: fixed
audience: admin
date: 2026-11-30
---
The healthcheck of the Docker stacks restarts the engine after three failed checks in a row, but only once the engine has answered correctly. It remembered that it had seen a good answer across container restarts and host reboots. So after `ddc restart dedalo`, a reboot or a code update, a start that took longer than about 90 seconds was stopped in the middle, before its database upgrade had finished, and the next start met the same fate. The healthcheck now forgets that answer whenever the engine starts again, and it never restarts an engine whose start-up marker says it is still starting. As before, it does not restart an engine whose health check says it needs a person, such as after a failed database upgrade.
