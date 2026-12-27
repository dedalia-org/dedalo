---
title: Restoring media from a backup no longer reopens media unpublished since.
type: security
audience: admin
date: 2026-12-24
breaking: false
---
The nightly copy held the files that say which media anyone may open, and the documented restore put the old ones back: the media of a record unpublished or deleted after that night was public again. The nightly copy no longer includes them, and the manual gives the [restore command](./administration/backup.md#backup-of-media-files) that leaves them out of the copies you already have. If you restored media before this release, run **Rebuild media index** in Maintenance once.
