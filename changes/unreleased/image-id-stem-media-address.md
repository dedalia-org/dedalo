---
title: An image file name already used in the same media folder by a record of another section is refused.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-12-image-id-media-file-stem
---
When an image field names its files by another field of the record (the image_id property), a
file name was only checked against the other records of the same section. But a virtual section
and its real section, or two sections whose images are stored in the same folder, write their
files to the same place: a record in one could take a name a record in the other already used, and
the next upload replaced that other record's image (the original went to the deleted folder).
Such a name is now refused when saved and at upload. The server's message names the record that
uses it with its section (for example rsc170/5); the page still shows the shorter label naming only
the record number. The folder counts in full: changing a record's named folder (its additional path)
onto a folder where another record already uses the same file name is refused too, also when the
name and the folder change in one save. Names in different folders (another initial media path,
another numbered sub-folder, or another named folder) are not affected. Two records that already share a name keep their files, and an upload
to either is refused, so the existing image is never replaced.
