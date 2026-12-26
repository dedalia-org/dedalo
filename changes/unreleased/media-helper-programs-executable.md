---
title: A media program that is a folder, or that the server may not run, is reported as missing.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The checks for ImageMagick, Ghostscript, `rsvg-convert`, `qt-faststart`, `ffprobe` and `pdfinfo` accepted any path that existed. A path that names a folder, or a file without permission to run, now counts as not installed, as Tesseract's already did, so the server says so at once and does not fail at the first conversion.
