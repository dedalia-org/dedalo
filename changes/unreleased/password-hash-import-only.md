---
title: Accounts can be moved between installations by CSV with their passwords.
type: security
audience: admin
date: 2026-12-22
breaking: false
wc: WC-2026-12-22-prehashed-password-import-only
---
The CSV import keeps a password cell that is already hashed by Dédalo, so the users of
another installation keep their passwords. Any other way of saving a password refuses a
ready-made hash: type the password itself.
