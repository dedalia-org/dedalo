---
title: A typo in the stored media access mode keeps media protected, media rule files are never written short, and the upload connection limit documents 0 for no limit.
type: fixed
audience: admin
date: 2026-12-17
---
- A media access mode stored by the media_control widget (`ts_state.json`) that is not a
  valid value, for example after a hand edit, is now read as `publication` and named in
  the server log, instead of switching media protection off.
- The media rule files, the media component locks and assembled uploads are written whole:
  a disk that fills during the write no longer leaves a shortened file in place.
- `DEDALO_UPLOAD_SERVICE_MAX_CONCURRENT` documents `0` for "no limit" (the documented
  `false` was read as the default 50). The v6 configuration migration turns `false` into `0`.
- An image annotation file is written correctly when the media path contains a `$` sign.
