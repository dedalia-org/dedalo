---
title: When the export files belong to another installation, for example after renaming the database, the root user can fix it from Maintenance.
type: added
audience: admin
date: 2026-12-28
wc: WC-2026-12-28-maintenance-tool-stores-widget
---
After renaming the database, or copying the private directory from another instance, every export failed with "The export storage directory is not usable", and the only way out was a command on the server.

**Maintenance → Tool storage** now shows the directory where exports are kept and what is wrong with it. If it belongs to another installation, the root user can set the old content aside and start a new store, without a restart. Nothing is deleted: the old files stay on the server until you remove them. The action is refused if the directory was being written to in the last hour, because another installation may be using it. See [troubleshooting](./install/troubleshooting.md#the-export-storage-directory-is-not-usable).
