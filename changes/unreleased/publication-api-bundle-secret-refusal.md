---
title: Pushing the Publication APIs never ships a credential file or a private key to a publication host.
type: security
audience: admin
date: 2026-12-11
---
A work system with no verified release (an install from a git checkout) builds the Publication
API bundles from its own files as they stand. A copy of a credential file left in
`publication/server_api` — an edit backup such as `v2/.env.bak` or `.env.development`, a backup
copy of the v1 configuration file beside it — or a private key was packed into the
bundle and installed on the publication host with the work system's database credentials. The
bundles now apply the same rule the publication-host kit always applied: a file named like a
credential, any copy of the v1 configuration, or a file holding a private key stops the push with
`bundle_refused:secret`, naming every such file, and nothing is sent. A key file is recognized
whatever the letter case of its extension (`SITE.KEY`, `BACKUP.PFX` as a Windows export writes
it), in the bundles and the kit alike. Move the files out of
`publication/server_api` and push again. A bundle built before this update is rebuilt on the
next push instead of being reused.
