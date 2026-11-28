---
title: The Docker image updater in build mode checks the new release's service pins before it moves anything.
type: fixed
audience: admin
date: 2026-11-28
breaking: false
wc: WC-2026-10-09-update-code-image-channel
---
In build mode (`DEDALO_IMAGE_MODE=build`) the image updater checks the release out in the stack
directory, which replaces the stack file. It used to compare the running PostgreSQL, MariaDB and
pgvector services with the stack file from before that checkout, so a release pinning a new
PostgreSQL major was not refused: the engine restart then started the new PostgreSQL on the old
data volume, which it cannot read, and the update ended rolled back after an outage. The updater
now reads the release's own stack file, before the backup when the checkout already has the
release and again right after checking it out, before building. A new major is refused as
*service_major_mismatch* and the previous checkout is put back; a minor or digest change the
release brings is reconciled as usual. `--check` reports what the release's stack file implies.
