---
title: Opening upload panels no longer starts one Tesseract process per request.
type: security
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-ocr-langs-probe-memo
---
To list the OCR languages it offers, the server asked Tesseract which language models are installed
on every upload-panel opening and every OCR upload, one process each time, so many requests at once
started many processes. The answer is now shared: requests arriving together wait for the same
check, and its result is reused for one minute. A language model installed while the server runs
appears in the upload panel within that minute, without a restart.
