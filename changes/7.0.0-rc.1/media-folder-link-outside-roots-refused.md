---
title: Production: a media folder linked to a disk the service cannot write is refused at the start.
type: changed
audience: admin
date: 2026-12-24
breaking: true
wc: WC-2026-11-28-writable-roots-remedy
---
On a production installation the server unit opens only the folders of the installation for writing. When `image`, `av` or another folder of `MEDIA_PATH` was a symbolic link to another disk, Dédalo started and then every upload into it failed. The server now refuses to start and names the folder and its target. **Action needed** if one of your media folders is such a link: remove the link and mount that disk at the folder's own place, `<media>/image` ([Re-rendering the units](./install/multi_instance.md#re-rendering-the-units)).
