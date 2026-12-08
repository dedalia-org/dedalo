---
title: An archive restore no longer writes files outside its records' own media, and restores user accounts or profiles only when you name them.
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-archive-restore-untrusted-scope
---
`bun scripts/archive.ts restore` trusted the file list of the archive it was given. An archive received from another installation could place a file anywhere under the media folder, including the files that decide which media are public and which browser cookies may read private media, and could add new Users or Profiles records, such as an administrator account with a known password. A restore now refuses, before writing any record or media file, a media file whose path is not one the media layout gives the record it belongs to. It also refuses an archive that carries the Users (`dd128`) or Profiles (`dd234`) section unless you name it with `--security-sections dd128,dd234`.
