---
title: The size of an SVG thumbnail no longer depends on DEDALO_SVG_THUMB_DPI.
type: changed
audience: admin
date: 2026-12-23
breaking: false
wc:
---
Every SVG is now drawn to fit 1024 × 1024 pixels before its thumbnail is made, so a small drawing gets a sharp
one. `DEDALO_SVG_THUMB_DPI` no longer changes the size. An SVG file larger than 32 MB is kept without a thumbnail.
