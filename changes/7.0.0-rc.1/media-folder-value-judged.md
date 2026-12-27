---
title: A field that names the folder of an audiovisual, 3D, PDF or SVG file refuses a value that cannot be a folder.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-11-media-item-shape
---
A media field can take the folder of its files from another field of the record (the `additional_path` property). Until now only images named by `image_id` checked that value, so an audiovisual or 3D record could be saved with a folder such as `box#1` or `../x`, and its media could no longer be found.

Saving such a field now refuses a value with a `.` or `..` part, a control character, or one of `" < > \ & # ? %`, for every kind of media.
