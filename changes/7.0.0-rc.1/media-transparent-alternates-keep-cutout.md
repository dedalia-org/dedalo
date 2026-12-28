---
title: Alternate image formats keep their transparency when they are rebuilt.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
With `DEDALO_IMAGE_ALTERNATIVE_EXTENSIONS` configured, a version built from Media versions or Update cache was made from the flattened JPG, so a cut-out image got a white background. It is now built from the uploaded file.
