---
title: Three settings with no use are retired.
type: removed
audience: admin
date: 2026-12-24
wc: WC-2026-12-24-retired-config-wire-fields
---
The server ignores these keys, and says so at start when `../private/.env` still sets one. Remove the lines when you can:

- `DEDALO_SECTION_USERS_TIPO`: the accounts are always kept in the section `dd128`. The key never moved them: another value only took the protections of that section away, so a user with read access to it could list every account of the installation.
- `DEDALO_NOTIFICATIONS`: nothing read it. The notice that somebody else is editing a field belongs to `DEDALO_LOCK_COMPONENTS`.
- `DEDALO_SESSION_CACHE_EXPIRE`: it was only shown. The upload panel now shows the real rule: an unfinished upload is removed after 24 hours without a change.
