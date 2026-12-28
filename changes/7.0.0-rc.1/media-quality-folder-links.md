---
title: A quality folder that is a symbolic link is no longer used.
type: changed
audience: admin
date: 2026-12-23
breaking: true
wc:
---
A media type folder (`image`, `av`…) may be a symbolic link to another disk, as before. A folder inside it (a
quality such as `original`, or one of the numbered folders) may not: Dédalo refuses to read or write the files
behind it. If your installation has one, mount the disk at that place instead of the link. The server log names
each linked quality folder when the server starts. See
[MEDIA_PATH](./administration/configuration/config.md#defining-media-base-path).
