---
title: The nightly media backup fails when the images are missing, instead of dropping the copies that hold them.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When a media folder on its own volume (for example `image`) was not mounted at a restart, the server created its empty subfolders on the bare mount point, and the backup took them for content. Every night then succeeded without images, and after fourteen nights no copy held any. The backup now looks for files, fails, raises the backup alarm and keeps the earlier copies ([Backup of media files](./administration/backup.md#backup-of-media-files)).
