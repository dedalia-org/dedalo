---
title: Restoring a backup into a new database keeps the text rules Dédalo needs.
type: fixed
audience: admin
date: 2026-12-24
breaking: false
---
The restore command (`bun scripts/restore.ts`) can restore a backup into a database that does not exist yet. That database was created with the defaults of the server, so on a server whose default locale is plain `C` the accents and capitals of non-English text were no longer matched in searches. It is now created with the same encoding and locale as an installed database. If the server still gives a database that cannot do this, the restore stops before it loads the backup and says why.
