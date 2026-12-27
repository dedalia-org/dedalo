---
title: An upload no longer makes the whole server wait while it checks the user's upload space, and two new per-user upload limits apply.
type: security
audience: admin
date: 2026-12-17
breaking: false
wc: WC-2026-12-11-upload-staging-quota
---
Before each upload, Dédalo used to go through every file the user had waiting in their upload area. A user with thousands of small unfinished uploads could make every request of every user wait for seconds. The hourly clean-up of abandoned uploads also ran inside whichever request triggered it.

Dédalo now keeps a running count for each user and checks an upload against it at once. It reads the upload area again in the background and before refusing anything, so a file that was imported or removed never blocks the next upload. The hourly clean-up now runs in the background.

Two new limits apply to each user, beside `DEDALO_UPLOAD_STAGING_QUOTA_BYTES`:

- `DEDALO_UPLOAD_STAGING_MAX_TRANSFERS`: unfinished uploads, 64 by default.
- `DEDALO_UPLOAD_STAGING_MAX_ENTRIES`: files waiting in the upload area, counting the pieces of uploads still arriving. 10 000 by default.

Set either to `0` to switch it off. An upload that would pass a limit is refused before anything is written, with a message that says which limit and how to free space. An upload piece with no content is now refused. See [the configuration reference](./administration/configuration/config.md).
