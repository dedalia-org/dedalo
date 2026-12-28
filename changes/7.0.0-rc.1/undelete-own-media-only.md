---
title: Restoring a deleted record brings back its own media files, never another record's.
type: fixed
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-11-12-image-id-media-file-stem
---
An image named by a field of the record (`image_id`) can be given to another record once the first record is deleted. When both records had been deleted, restoring the first one from the Time Machine brought back the second record's image.

Each deleted file now records which record it belongs to, and restoring a record takes only the files its deletion removed. A file you deleted while the record still existed (a quality, a version) stays deleted. A file deleted before this change whose name came from `image_id` cannot be matched to its record: the restore leaves it in the `deleted` folder and says so, and an administrator can put it back by hand.
