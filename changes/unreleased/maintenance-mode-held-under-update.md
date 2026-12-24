---
title: Maintenance mode can no longer be turned off while an update is rewriting the database.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-maintenance-switch-held-under-update
---
The switch in **Check config** let the superuser re-open the installation in the middle of an update run. People could then save into a database that was being updated, and a restore from the backup of that run would lose what they saved. The switch now refuses while an update run is in flight, or while another operation that rewrites the database is running, and names the run. On a Docker installation it also refuses while an image update is requested or running. The run also checks maintenance mode before each of its phases and just before the new code goes in. Turning maintenance mode **on** is never refused.

After a code rollback, an update run that only brings the data up to date no longer fails because the database holds a migration of the release that was rolled back: the check says so and goes on. See [Updates](./administration/updates/index.md).
