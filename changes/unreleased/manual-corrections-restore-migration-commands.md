---
title: The restore, the v6 migration and the semantic-index commands in the manual work as written.
type: fixed
audience: admin
date: 2026-12-24
---
- **[Restoring a backup](./administration/backup.md)**: start the engine before rebuilding the media derivatives. The *update cache* tool runs only inside the engine, so the old order could not be followed. The command that restores the publishing database now names the database, not the dump file.
- **[Migrating from v6](./install/migrating_from_v6.md)**: step 8.5 looked for a service and a socket that a migrated host does not have, so it proved nothing. It now names those of the instance, with one check for nginx and one for Apache. **If you migrated a host, run step 8.5 again.** On **nginx**, the web server's user stays in the instance's group (step 8.2).
- The same page now gives its commands with the full path of Bun, which `sudo` does not find by itself, and says where to look when the first health check fails: no service exists at that point.
- **[Semantic index](./administration/ai/rag_cookbook.md)**: the cron line that feeds the index used a bare `bun` and a log directory that does not exist, so nothing was indexed. Compare your line with the new one.
- **[Site builder](./administration/site_builder.md)**: granting the tool is not enough. The user must also be a developer or a global administrator.
- Corrected too: the boolean meaning of a nested group in the [search query manual](./api/sqo.md), the `time` values of the [date examples](./core/data_model/dd_date.md), and names of tools, files and functions that no longer exist.
