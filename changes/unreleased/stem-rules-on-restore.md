---
title: Restoring or undeleting a record can no longer make two records share an image's file name.
type: fixed
audience: user
date: 2026-12-13
---
When an image takes its file name from another field of the record, saving that field
already refused a name another record uses, and refused renaming it while files existed
under it. A Time Machine restore of the whole record, or the undelete of a deleted record,
skipped both checks: two records could end up showing the same picture, and deleting one
then moved the other's files away. Both are now refused with the same message as a save.
