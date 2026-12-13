---
title: A malformed media entry can no longer break the reading of a record.
type: fixed
audience: developer
date: 2026-12-11
wc: WC-2026-12-11-media-item-shape
---
Saving a media component now refuses an entry whose language code or stored file name could not be a media file address (`request.invalid_data`), instead of storing it. For audiovisual records that already hold such an entry, reading the record no longer fails: that one entry is shown with the file information it had, and everything else reads as usual.
