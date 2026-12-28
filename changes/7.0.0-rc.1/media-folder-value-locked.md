---
title: The value that names the folder of audio, video, PDF, 3D and SVG files cannot be changed while files exist.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-23-media-folder-lock-and-original-rotate
---
Where the folder of a media field comes from another field of the record (`additional_path`), changing that value left the files behind and the record without them. Such a change is now refused, naming the files. Delete the media first, then change the value.
