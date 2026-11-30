---
title: The boot refusal for a moved DEDALO_BACKUP_DIR now names the right value to set back.
type: fixed
audience: admin
date: 2026-11-30
---
The installer writes `DEDALO_BACKUP_DIR=<backup directory>/db` into `.env`, but the writable-roots manifest recorded the planned value without `/db`. When the key had been moved, the boot refusal therefore told you to set it back to the wrong directory. The manifest now records the same `<backup directory>/db`. Re-render the units with `--refresh-units` to update an existing manifest. The hand-install manifest in [Manual install](./install/manual_install.md) is corrected too, and now carries `code_backup_root`.
