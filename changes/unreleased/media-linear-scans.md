---
title: Uploaded files and stored texts are checked in linear time.
type: security
audience: admin
date: 2026-12-05
wc: WC-2026-12-05-media-chain-chunk-cap
---
Checking an uploaded SVG, an uploaded audio/video container, an SVG envelope during media repair,
and the images inside a rich text used to cost time that grew with the square of a crafted
input — one upload could hold the server for seconds. Each check now runs in time proportional
to the file or text. An uploaded audio or video file made of more than a million top-level
chunks (no real file has that many) is refused as invalid.
