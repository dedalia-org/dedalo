---
title: Publication API v2 audiovisual fragments now play the passage they show.
type: fixed
audience: admin
date: 2026-12-07
breaking: false
wc: WC-2026-12-07-publication-api-v2-timecode-estimate
---
The v2 AV endpoints read a timecode format that Dédalo transcriptions do not use, so on real interviews every free-search fragment pointed at `?vbegin=0&vend=0` and `/av-indexation-fragment` returned the whole transcription with its marks. They now read the transcription's `[TC_…_TC]` marks. The window of a search fragment is estimated for the excerpt's first and last characters, interpolating between the surrounding marks over the spoken text only (index marks and HTML do not count). It is rounded outward to whole seconds, so the clip never cuts the first or last word. An indexation fragment returns just the passages that overlap its window, without marks.
