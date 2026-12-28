---
title: Images, SVG files and 3D models can no longer be changed by two operations at once.
type: fixed
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-media-component-hold-all-models
---
Audio/video components already allowed only one upload, build or repair at a time. Images, SVG files and 3D models now follow the same rule: while one upload, version build, rotation or Regenerate is running on a component, a second one is refused with "a build is running" instead of mixing its files and file information with the first. PDF files are unchanged: a new PDF still stops the text recognition running on the previous one.
