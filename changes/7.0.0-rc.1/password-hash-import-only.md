---
title: The CSV import keeps account passwords already hashed by Dédalo.
type: security
audience: admin
date: 2026-12-22
breaking: false
wc: WC-2026-12-22-prehashed-password-import-only
---
Users imported by CSV from another Dédalo keep their passwords: a password cell that is
already hashed by Dédalo is stored as it is. Any other way of saving a password refuses a
ready-made hash: type the password itself.
