---
title: With a custom list of public media qualities, the subtitles and rich-text image folders still cannot hide a private file.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-11-media-served-tree-allowlist
---
The web-server rules serve a published file only from a public quality folder, and refuse to treat a folder of the same name deeper in the path as that quality. The subtitles folder and the folder of images inserted into rich text were protected this way only while the public list named them, which is the default. If you set `DEDALO_MEDIA_PUBLIC_QUALITIES` without them, they are now protected too. With the default list, the generated rules do not change.
