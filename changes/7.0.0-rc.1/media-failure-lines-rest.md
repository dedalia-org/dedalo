---
title: Error lines of media jobs, version tools and bulk edits no longer show server paths or program output.
type: security
audience: user
date: 2026-12-16
wc: WC-2026-12-11-media-failure-lines-wire-safe
---
When a media job, the PDF transcription, the media versions tool, the media cache repair or
"Propagate data" failed for one file or record, the error line could contain where the server
stores its files and the raw output of the conversion program. These lines now show a plain
error sentence; the details are written to the server log. The file lists of the media
versions tool show paths inside the media folder only. A PDF transcription whose stored text
would be larger than `DEDALO_PDF_TEXT_MAX_BYTES` is now refused, and nothing is written.
