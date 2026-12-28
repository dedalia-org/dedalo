---
title: A duplicated record keeps the still image and the subtitles of its video.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-duplicate-refused-while-media-busy
---
Duplicating a record copied its media files but not the still image (posterframe) of a video or a 3D model,
nor the subtitles of a video. Both are now copied.

A record is also no longer duplicated while one of its files is being uploaded or a new version of it is being
built, which could leave the copy with files of two different versions, or without files. Dédalo says so and
creates nothing. Duplicate again when the upload or the build ends.
