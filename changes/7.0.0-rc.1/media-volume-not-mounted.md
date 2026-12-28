---
title: Nothing is written while the media volume is not mounted.
type: fixed
audience: admin
date: 2026-12-18
wc: WC-2026-12-18-media-write-unmounted-volume
---
When the media volume was not mounted, an upload created the media directories again on the empty mount point and stored the file on the system disk. Once the volume came back, that file was hidden behind it. Uploads, imports, processing, archive restores and the publication of files are now refused and nothing is written: the user reads that media storage is not configured on this server, and the server log says which directory is missing and what to do. Logging in and editing text keep working. Withdrawals from publication wait and are retried once the volume is back. A publication to a database still publishes its records, and its result says when their media could not be opened to the public: mount the volume, then use *Rebuild media index* in Maintenance. A publication that was cancelled or that failed now lists the errors its published records reported, too.

An installation whose media root never held the media directories (a root prepared by hand, or an upgraded archive without any media) now has its uploads refused, and its withdrawals of published files waiting, until they exist: run the installer, or create one of them, for example `image`, and restart the server. See [the media root parameter](./administration/configuration/config.md).
