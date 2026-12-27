---
title: The server says when a media folder is on a volume without hard links.
type: added
audience: admin
date: 2026-12-25
breaking: false
---
On a volume without hard links (exFAT, FAT, some network shares) every upload and new version of a media
file failed with a system error, and nothing was said when the server started. Hard links are now a stated
requirement of the media folder and of the folder of the media job files. The server checks both at every
start and still starts without them: its log and the *System info* panel in Maintenance name the folder, the
reason and what to do, and a refused upload gives the same reason. The installer checks the media folder too.
See [the media root parameter](./administration/configuration/config.md#defining-media-base-path).
