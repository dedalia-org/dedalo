---
title: Backups and the installer connect to PostgreSQL with the configured TLS mode.
type: fixed
audience: admin
date: 2026-12-24
breaking: true
---
`DB_SSLMODE` ruled the server's own connections only. The nightly database backup and the PostgreSQL commands of the installer let the client choose, so with `DB_SSLMODE=require` a backup could travel in clear text. Both now use `DB_SSLMODE`, as do the backups made and restored from the maintenance area and the ontology recovery files, and the backup of the vector database uses `DEDALO_RAG_DB_SSLMODE` when it is set. **Action needed** only if you set `verify-ca` or `verify-full`: `pg_dump` looks for the certificate authority in `~/.postgresql/root.crt` of the service user, and the backup fails without it. Put the file there, or set `PGSSLROOTCERT` in `../private/.env` ([The nightly backup](./administration/backup.md#the-nightly-backup)).
