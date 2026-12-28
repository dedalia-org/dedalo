---
title: Replacing or deleting a media file also reaches an original whose file type is no longer accepted.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
When a file type was taken off the list of accepted ones, originals already stored with it were no longer seen: a new upload left the old one beside it, and deleting the record left it in the media folder. They are now found by the field's own data and moved aside with the rest.
