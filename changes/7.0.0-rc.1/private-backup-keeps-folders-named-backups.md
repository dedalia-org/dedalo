---
title: The nightly backup of the private folder no longer skips folders named `backups` inside it.
type: fixed
audience: admin
date: 2026-12-24
breaking: true
---
The backup left out every folder named `backups`, at any depth: the record of the ontology's changes, and the secrets of a publication host with that name. Only the database dumps (`backups/db`, `backups/rag`) and the temporary export files are left out now, and the backups themselves when the backup folder lies inside the private folder. **Action needed** on a production installation: the change is in the backup unit, so [re-render the units](./install/multi_instance.md#re-rendering-the-units) once after the update.
