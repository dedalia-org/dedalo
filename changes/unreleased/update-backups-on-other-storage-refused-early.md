---
title: A code-backup folder on another disk is reported before a code update starts.
type: fixed
audience: admin
date: 2026-12-23
---
The update panel, the refusal messages and the manual told you to mount other storage at
`<instance>/backups/code` to keep the code backups there. Every code update and code restore then
refused at its last step, after the download and the test start, although the panel said it was
ready. The panel now has a line for it, *Backup folder on the same filesystem as the code*, and an
update or a restore refuses before it downloads anything. An update renames the code folder into
the backup folder, which only works on one filesystem: keep that folder where it is and copy the
backups to the other storage. See
[How a code update works](./administration/updates/updating_code_options.md#what-else-makes-the-update-refuse).
