---
title: Stopping an update works until something changes, and an update no longer starts beside an image update.
type: fixed
audience: admin
date: 2026-12-23
---
A stop asked from the maintenance panel was not seen by a code restore, an ontology update or an update run that was still taking its backup: they went on after the panel said they had stopped. They now stop at the last point where nothing has changed. On Docker, an update run is refused while an image update is requested or running on the host, which would have replaced the container under it. See [the update run](./administration/updates/index.md#when-a-phase-fails).
