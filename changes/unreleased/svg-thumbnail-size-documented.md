---
title: The setting DEDALO_SVG_THUMB_DPI is removed; every SVG is drawn to fit 1024 × 1024 pixels before its thumbnail is made.
type: changed
audience: admin
date: 2026-12-23
breaking: false
wc:
---
A small drawing now gets a sharp thumbnail. The setting no longer changed anything. A `DEDALO_SVG_THUMB_DPI` line
left in the `.env` file is ignored; the server starts as before. An SVG file larger than 32 MB is kept without a thumbnail.
