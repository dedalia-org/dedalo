---
title: The nightly media backup copies linked media folders, and fails when the media volume is not mounted.
type: fixed
audience: admin
date: 2026-12-23
breaking: true
---
A media type folder (`image`, `av`…) may be a symbolic link to another volume. The nightly backup copied only the link and reported success, so no generation held those originals. It now copies the files. When the media volume, or the volume of one media type, was not mounted, the backup recorded an empty generation, also as a success; after fourteen such nights no real copy was left. That run now fails, raises the backup alarm, copies nothing and keeps the earlier generations. The site-builder backup follows the same rule: an empty source no longer erases its only copy. **Action:** on a host installation run `--refresh-units` for each instance, because the backup runs root's own copy of the script. If one of your media folders is a link, check that the next generation holds its files, and that the backup disk has room for them. When you restore over a linked folder, use `rsync --keep-dirlinks`. See [Backup › Backup of media files](./administration/backup.md#backup-of-media-files).
