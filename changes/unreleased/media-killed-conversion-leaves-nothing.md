---
title: A conversion interrupted by a restart leaves no temporary files.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
Image and PDF conversions killed at their time limit or at a restart left working files, some of several gigabytes, in the media folders. Files left by earlier versions (`magick-*`) are not removed: delete them by hand.
