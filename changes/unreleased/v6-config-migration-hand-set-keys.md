---
title: Migrating the v6 configuration accepts the keys you set by hand, and applies tool settings on a new installation.
type: fixed
audience: admin
date: 2026-12-23
---
`dedalo:migrate-config --execute` refused to run when a required key had no fixed value in the v6
configuration, even after you set it in `../private/.env` as the message asked. On an installation with no
`.env` yet, it also tried to write the tool settings to a database other than the migrated one.
