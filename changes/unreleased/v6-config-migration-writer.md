---
title: The v6 configuration migrator now writes every value so the server reads it back exactly, and no longer carries two settings whose meaning changed.
type: fixed
audience: admin
date: 2026-12-11
breaking: false
---
`scripts/migrate_v6_config.ts` wrote each value raw. A value with a ` #`, a leading or trailing space, or quotes was then refused or misread by the server's own reader. Each line is now written in the plainest form that reads back exactly, quoted only when it has to be, and a value no line can hold (a line break) stops the migration before anything is written. The existing `private/.env` is kept as a backup copy and is never moved away. Two settings changed meaning and are no longer copied: `DEDALO_TOOL_EXPORT_FOLDER_PATH` (v7 writes exports to `DEDALO_EXPORT_ARTIFACTS_DIR`; the report names it), and the old media protection switch (see the media access note in this release). A v6 `DEDALO_UPLOAD_SERVICE_CHUNK_FILES=false` is written as `0`, the v7 way to switch upload chunking off. See [Migrating from v6](./install/migrating_from_v6.md).
