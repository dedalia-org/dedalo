---
title: Restoring an archive can no longer give a Users record another account's login name, nor change root's password
type: security
audience: admin
date: 2026-11-28
wc: WC-2026-11-28-username-unique-on-save
---
`bun run scripts/archive.ts restore` writes every archived record exactly as it was archived, and so it skipped two rules every save keeps. A restored Users record could carry a login name another account already held — and a name two accounts hold cannot log in — and `--on-existing-record overwrite` could put another password on the root account. The restore now refuses both, with the same messages a save gives ("The username '…' is already used by another account: choose another one"; root's password is changed only with `bun run root:password`), and no record of the archive is written. The names are checked as they stand once the whole archive is in place, so an archive whose accounts swap or pass on login names among themselves restores, while two archived accounts carrying the same name are refused. Rename the colliding account, or leave root's record out of the archive, and run the restore again.
