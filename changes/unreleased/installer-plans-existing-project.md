---
title: "The installer can install a project that already has a v7 database: one migrated from v6, or moved from another server."
type: added
audience: admin
date: 2026-12-29
---
Choose **Existing project** on the first screen, or give `--project existing` (not on the trial route). The project's records come from a backup file or from the database where it is. Its settings come from a v7 `.env`, from a v6 configuration directory, or from your answers. Passwords stored by v6 are converted, so users keep theirs.

No seed, ontology or thesaurus is installed. A database in place is checked and backed up before anything changes in it, and `--abort` never deletes the project's records. The media must already be in its folder: the installer checks it and never copies or changes it.

**Update data** stays a separate action in Maintenance. The installer says when it is due.

See [An existing project](./install/installer_reference.md#an-existing-project) and [Migrating a v6 install to v7](./install/migrating_from_v6.md#61-do-not-run-the-installer).
