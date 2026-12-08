---
title: Media folder names may no longer contain & # ? % or a backslash.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-12-image-id-media-file-stem
---
When a media field stores its files in a folder named by another field of the record (the
additional_path property), a folder name containing `#`, `?`, `%`, `\` or a tab or line break
produced links that pointed at the wrong place or failed, and one containing `&` broke the image's
vector layer in the edit view. Such a folder name is now refused like `"`, `<` and `>` already
were: the media tools stop before writing anything. Choose a name without these characters, for
example `R-D` instead of `R&D`.
