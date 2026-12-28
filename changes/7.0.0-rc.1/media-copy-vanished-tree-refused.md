---
title: A dropped media volume no longer wipes the media of the publication hosts
type: fixed
audience: admin
date: 2026-12-11
---
When the media folder of the work server was briefly missing or empty — an external volume that dropped, or a mount that was not ready yet — the periodic copy of published media to the publication hosts read it as "nothing is published any more": it withdrew every record and deleted every copied file on every copy-mode publication host, and the public sites lost all their media until a full re-transfer. The same happened, on a smaller scale, when one temporary read error on a network volume made part of the publication markers look absent.

Now a copy round whose media folder is missing, whose publication markers are missing while the host still holds media, or whose public quality folder is empty while the host holds files under it of records that are still published here is **refused**: nothing is withdrawn or deleted, the publication host turns red in the maintenance panel with `media.not_configured` and the reason, and the copy resumes by itself at the next period once the folder is back. A read error on the publication markers now stops the run instead of being taken for "not published". The rounds that delete a very large number of files (a mass unpublish, a narrowed quality list) now work in bounded steps, so they finish instead of failing every period.

A media folder that is only PARTLY missing (one sub-folder on a volume that dropped) passed those checks. Now a copy round that would delete files of records that are still published here, but whose files are missing, is refused the same way when they are more than half of the files a publication host holds (and at least 100 of them). The share is the new setting `DEDALO_MEDIA_COPY_MAX_DELETE_SHARE` (default `0.5`; read at server start, `1` turns the rule off). Deleting the files of records you unpublished, however many, is never held back by it. A quality folder emptied on purpose — its records deleted or unpublished, or its section's media path moved — has its copies deleted on the publication host as usual.
