---
title: A duplicated record keeps the still image and the subtitles of its video.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-08-08-media-thumb-handler
---
Duplicating a record copied its media files but not the still image (posterframe) of a video or a 3D model,
nor the subtitles of a video. Both are now copied. A file is also no longer copied while somebody uploads or
builds a new version of it, which could leave the copy with files of two different versions: that field of the
new record stays without files and the server log names it. Duplicate again when the upload ends.
