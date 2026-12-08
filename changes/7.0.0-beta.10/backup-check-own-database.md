---
title: The backup check before a destructive maintenance action or a code update now counts only dumps of this installation's database.
type: fixed
audience: admin
date: 2026-11-30
---
The check accepted any fresh, readable `*.backup` file in the backup directory. In a directory shared by several installations, after a database rename, or with a copied-in dump, an action could run with no restore point for the database it changed. A dump now counts only when its name carries this database (`<date>.<database>.<…>.backup`, the form both the panel and the nightly job write). See [backups](./administration/backup.md).
