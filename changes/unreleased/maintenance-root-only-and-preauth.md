---
title: Only root can switch maintenance mode or the banner, and maintenance also holds password recovery
type: security
audience: admin
date: 2026-11-30
wc: WC-2026-11-30-maintenance-root-and-preauth
---
Any administrator who could open the maintenance area could switch maintenance mode or the site-wide
banner on or off; the documentation said only root could. Now only root can (`perm.superuser_required`
for anyone else). While maintenance mode is on, the two password-recovery forms are refused too: they
change a stored password, which maintenance exists to prevent. A browser that still holds another
user's session can now log out and log in as root during maintenance; before, it was stuck until the
session expired. See [maintenance mode](./administration/maintenance_status.md).
