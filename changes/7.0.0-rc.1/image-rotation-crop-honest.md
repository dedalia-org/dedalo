---
title: Rotating or cropping an image changes all of its files or none, and a crop without rotation is shown.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc: WC-2026-12-11-media-rotate-fragment-bounds
---
- When the retouched master was a layered PSD or a TIFF of several pages, the other versions were rotated and
  the master was not, so the next rebuild undid the rotation. Now nothing is changed and the message names the
  file to edit.
- A crop without a rotation was applied, but the tool said that it could not be and kept showing the old image.
