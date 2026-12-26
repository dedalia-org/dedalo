---
title: An image file name (image_id) that differs from another record's only in upper or lower case is refused, because many media volumes store both as one file.
type: fixed
audience: user
date: 2026-12-17
wc: WC-2026-11-12-image-id-media-file-stem
---
On a media volume that ignores case — macOS, Docker Desktop on macOS, most Windows/SMB network
shares — `MI-001` and `mi-001` are the same file. Two records could hold those two values, and
an upload to one replaced the other's master image. The uniqueness rule now compares the values
without regard to case or accent spelling, and names the record that already uses the name. Accented and non-Latin letters are compared the same way on every database, also one created with the plain `C` locale.
The folder that a field of the record names (`additional_path`) is compared the same way, so `Fotos` and `fotos`, or `a//b`
and `a/b`, count as one folder when two records of different sections hold the same file name.
