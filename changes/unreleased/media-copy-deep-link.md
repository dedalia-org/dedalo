---
title: Copy mode no longer deletes the copies of media kept behind a link inside a quality folder.
type: fixed
audience: admin
date: 2026-12-17
---
When a folder or file below a public quality folder was a symbolic link (an AV bucket moved to another volume, for example), a publication server in copy mode ignored it without saying so. Files linked before the first copy were never copied while the round reported success, and copies already held were deleted from the publication server and their records withdrawn there. Such a link is now named on the panel (the round shows *linked quality*), and the copies the publication server already holds under it are kept. See [Publication host troubleshooting](./install/publication_host_troubleshooting.md).
