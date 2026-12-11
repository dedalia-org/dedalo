---
title: Publication host: re-running init no longer drops a declared `audit_retention_months`.
type: fixed
audience: admin
date: 2026-12-11
---
Before, `install.sh` or `provision init` rewrote the instance declaration without
`audit_retention_months`, on the first run with a draft that held it and on every re-run
after it was added by hand. The audit rotation then went back to keeping every sealed
segment, with only a generic diff line in the plan (none under `--yes`). The key is now
carried like every other declaration key, and a gate round-trips every key the declaration
has through init. If you declared a retention, check that your declaration still holds it
after this update; see [the audit trail](./install/publication_host_operations.md#the-audit-trail).
