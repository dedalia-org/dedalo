---
title: A code update that rolled itself back stays rolled back when the new code restarts.
type: fixed
audience: admin
date: 2026-11-30
breaking: false
---
When an update run failed after the code swap and ordered the previous code back (`ROLLED_BACK_CODE`), a restart of the new code before the supervisor acted (a crash under `Restart=always`, a reboot) used to confirm the update: `/health` turned green, the rollback never happened and the failed release kept serving. The order is now kept in the run's journal: the new code boots red, runs no migration and confirms nothing until the previous code is back. To keep the new code on purpose, run `bun run update abort <note>` and restart. See [Updates](./administration/updates/index.md).
