---
title: 4:3 videos at 30 frames per second get their web version.
type: fixed
audience: user
date: 2026-12-23
breaking: false
wc:
---
There was no encoding profile for 4:3 video at 30 frames per second, nor for 4:3 in the 720 and 1080 qualities:
the upload ended as correct and the record had no playable version. All the combinations exist now, and an
upload whose web version cannot be built reports an error. Widescreen recordings from tape are recognised by
the shape they are shown in, so they are no longer encoded as 4:3.
