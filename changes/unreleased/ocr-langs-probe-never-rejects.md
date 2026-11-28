---
title: A momentary Tesseract failure no longer breaks the upload panel for a minute.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-11-28-ocr-langs-probe-never-rejects
---
If Tesseract could not be started at the moment the server checked its installed language
models (for example while a system package upgrade was replacing it), the shared one-minute answer
was an error, so system information and OCR uploads failed until it expired. The failure now counts
as "no OCR languages" for that minute, as a failing Tesseract always did. The minute is also
measured on a clock that system time changes cannot move back.
