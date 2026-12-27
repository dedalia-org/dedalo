---
title: The nightly backup uses the right password when it holds a backslash.
type: fixed
audience: admin
date: 2026-12-23
breaking: false
---
The engine and systemd read `../private/.env` by different rules, and systemd drops a backslash outside quotes, so the backup failed to log in. The installer now writes such a value in single quotes. On an existing installation, check a line with a backslash by hand: see [Backups](./administration/backup.md).
