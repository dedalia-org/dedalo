---
title: A database restored by the restore door keeps the encoding, locale and access rights of the one it replaces.
type: fixed
audience: admin
date: 2026-11-30
---
The restore door restores into a new database and then swaps it in. That new database used to be created with the server's defaults, and a dump does not carry database-level properties. A restore on a server whose default locale or encoding differs could therefore change how text sorts and compares, and it dropped the target's access rights: `PUBLIC` could connect again, and roles granted access lost it. The new database now takes `UTF8`, the target's locale and the target's access list. It is read back and checked before anything is restored into it; a mismatch drops it and leaves the target untouched. With no target yet, it gets the installer's isolation: `PUBLIC` cannot connect.
