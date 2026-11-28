---
title: An image file name stored before & # ? % were refused can no longer be changed while its files exist.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-12-image-id-media-file-stem
---
When an image field names its files by another field of the record (the image_id property), a name
saved before `&`, `#`, `?` and `%` became refused (for example `R&D_1`) still has its image files
on disk under that name. Changing that name was accepted, and the files were left behind with no
record pointing to them. The change is now refused while those files exist, and the message names
the files: rename them on the media server to the new file name, then save the new name. A name
with no files under it can be changed as before. A name that is another record's file name (for example `rsc29_rsc170_5` on record 7) is
not locked by that other record's own files: those stay the other record's, and the name can be
changed.
