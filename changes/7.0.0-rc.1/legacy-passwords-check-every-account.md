---
title: The Legacy passwords check covers every account, and says that only root can run it.
type: changed
audience: admin
date: 2026-12-23
breaking: false
wc: WC-2026-11-19-maintenance-legacy-passwords-widget
---
**Maintenance → Legacy passwords** is now `root`'s alone, because it tries decryption keys
against every account. Another administrator sees the counts and a note instead of the form.
Up to five checks can be started per minute, however many accounts each one works through.
See [Migrate the passwords](./install/migrating_from_v6.md#62-migrate-the-passwords).
