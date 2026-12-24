---
title: Docker: a backup service that cannot run its scripts is reported as unhealthy.
type: fixed
audience: admin
date: 2026-12-24
---
A checkout made with a restrictive umask (027 or 077) closed the backup scripts to the container. Nothing was copied, and `docker compose ps` still showed the service as healthy. It is now unhealthy from its start and `BACKUP_FAILED` names the script; the installer refuses such a checkout. [Backups from a container](./install/docker.md#backups-from-a-container) says how to look at the result.
