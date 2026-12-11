---
title: A misplaced upload staging directory can no longer cost a record its master, and a refused PDF upload no longer stops OCR.
type: fixed
audience: admin
date: 2026-12-11
---
`DEDALO_UPLOAD_TMP_SUBDIR` must now be a subdirectory of the media root that is not inside a media type folder. Any other value is refused as a configuration error, and no upload is accepted until it is corrected. Before this, a staging directory on another disk made every re-upload move the current master to `deleted/` and then fail to move the new file in, which left the record with no master. An upload now moves its file next to the target first, so a failure at that step leaves the current master untouched and the uploaded file in staging. A PDF upload that is refused (missing file, wrong or disallowed extension) no longer stops an OCR job already running on that record.
