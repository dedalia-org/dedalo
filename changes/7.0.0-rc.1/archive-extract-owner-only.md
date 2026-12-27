---
title: An archive extraction is now readable only by the user who made it, because it can hold password hashes and tool secrets.
type: security
audience: admin
date: 2026-12-16
---
`bun scripts/archive.ts extract` copies every record exactly as stored, so an archive of the Users
section holds each account's password hash and recovery address, and one of the tool configuration
holds its secrets. Its folders and files were created readable by every account on the server. They
are now readable by the operating-system user that ran the extraction only, like a database backup.
Keep that when you move an archive (for example `tar -p`). See [Exporting data](./using/exporting_data.md).
