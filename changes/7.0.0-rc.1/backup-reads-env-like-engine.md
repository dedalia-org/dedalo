---
title: The nightly backup reads the settings file by the engine's rules
type: fixed
audience: admin
date: 2026-12-26
---
The backup got the settings of `../private/.env` through systemd, which reads some characters differently: a database password with a backslash was one password for Dédalo and another for the backup, which then failed. The backup scripts now read the file themselves, by the same rules as Dédalo. A line Dédalo refuses (a comment after a value, a quote that is not closed) stops the backup too, and the journal names the line and the key, never the value. So does a NUL byte in the file, or a value the backup needs that is not UTF-8 text, although Dédalo itself runs with them: save the file as UTF-8. The rest of the file no longer reaches `pg_dump` or `rsync`.

Run `--refresh-units` on a host made by the installer. On a host set up by hand, install the scripts and write the backup units again: remove `EnvironmentFile=` and add `--env-file <install folder>/private/.env` to the database and media lines. Until then the old units work as before.
