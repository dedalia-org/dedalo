---
title: Migrating a v6 config now moves database dumps to DEDALO_BACKUP_DIR and no longer copies DEDALO_BACKUP_PATH.
type: fixed
audience: admin
date: 2026-11-30
---
In v6, `DEDALO_BACKUP_PATH` was the backup root and the dumps went to its `/db`. In v7 the key with that name only sets where a code update keeps the previous tree. The config migration used to copy it unchanged. The dumps then stayed in `../private/backups/db`, and code updates could be blocked. Now `DEDALO_BACKUP_PATH_DB` becomes `DEDALO_BACKUP_DIR`, and the migration drops `DEDALO_BACKUP_PATH` and states why. If the v6 root was computed at runtime, the key is listed as NOT MIGRATABLE, so you set it by hand. See [Migrating from v6](./install/migrating_from_v6.md#52-hand-set-keys).
