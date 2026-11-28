---
title: Image file names may no longer contain & # ? or %.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-12-image-id-media-file-stem
---
When an image takes its file name from another field of the record (the image_id property, for
example the Filename field of Images), a name containing `#`, `?` or `%` produced links that
pointed at the wrong file or failed, and a name containing `&` broke the image's vector layer in
the edit view. Such a name is now refused like the other characters that cannot appear in a file
name (`/`, `\`, `"`, `<`, `>`): the upload and the media tools stop before writing anything, with
a message naming the record. Choose a name without these characters, for example `R-D_1`
instead of `R&D_1`.
