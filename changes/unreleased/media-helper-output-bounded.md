---
title: A crafted audio/video or PDF upload can no longer exhaust the server's memory through the media helper programs.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-media-streams-named-entries, WC-2026-12-11-media-child-output-caps
---
Dédalo runs helper programs (`ffprobe`, `pdftotext`, …) on every uploaded file, and read their whole answer into memory. The size of that answer is chosen by the file: a video whose metadata tag is mostly control characters, or a small PDF whose pages all repeat one compressed block of text, produced gigabytes and could stop the server for every user. Now every answer is read up to a limit and the helper is stopped past it: `DEDALO_MEDIA_CHILD_OUTPUT_MAX_BYTES` (4 MB) for file descriptions, `DEDALO_PDF_TEXT_MAX_BYTES` (32 MB) for the text extracted from a PDF. A file over a limit is refused with a "too large" message and nothing is written. Video probes now ask only for the few values Dédalo uses, so the stream list the player reads carries those values only. Separately, *Conform headers* in the media versions tool now refuses the original (master) file, keeps every audio, subtitle and timecode track of the file it conforms, and never overwrites an earlier preserved copy — the earlier one goes to the `deleted` folder.
