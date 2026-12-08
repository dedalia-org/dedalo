---
title: Thesaurus indexation thumbnails use the media folder's naming rule.
type: fixed
audience: user
date: 2026-11-28
wc: WC-2026-11-28-indexation-grid-media-folder
---
In a term's indexations list, an image whose files live in a folder named by another field of the
record (the additional_path property) now points at the folder the file was actually saved in. A
folder name the media tools refuse (one containing `&`, `#`, `?`, `%`, `\`, `"`, `<`, `>`, a tab, a
line break or a `..` step) no longer produces a broken link there: that one thumbnail is left
empty and the rest of the list is shown. Rename the folder value to show it again.
