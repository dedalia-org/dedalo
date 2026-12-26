---
title: If the update from 7.0.0-beta.10 fails and is rolled back, switch maintenance mode off yourself.
type: changed
audience: admin
date: 2026-12-23
---
When an update fails after the restart, the version that failed leaves maintenance mode on,
and the version that is put back returns it to the state it had before the update.
7.0.0-beta.10 cannot do that second half: once it is back in service, only the root user can
log in and everybody else is refused until you act.

To open access again, log in as root, open Maintenance → Check config and press
**Deactivate maintenance mode**. See [changing the maintenance status](./administration/maintenance_status.md#changing-to-maintenance-mode)
and [the update run](./administration/updates/index.md#when-a-phase-fails). This concerns
only an update that starts on 7.0.0-beta.10 or an earlier version.
