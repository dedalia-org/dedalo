---
title: Each user's upload area now has a size limit, and abandoned uploads are cleaned up for everyone.
type: security
audience: admin
date: 2026-12-11
wc: WC-2026-12-11-upload-staging-quota
---
Files uploaded but not yet imported, and unfinished uploads, now count against a per-user limit, `DEDALO_UPLOAD_STAGING_QUOTA_BYTES` (20 GB by default, `0` switches it off). An upload that would go past it is refused with a message telling the user to import or remove staged files first. Unfinished uploads untouched for 24 hours are now collected for every user, by a sweep that runs at most once an hour when anyone uploads or opens an upload list. Before, they were only collected when the same user opened the same upload list again. Files waiting to be imported are never removed.
