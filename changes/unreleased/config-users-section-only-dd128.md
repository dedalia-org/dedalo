---
title: The server refuses to start when `DEDALO_SECTION_USERS_TIPO` is not `dd128`.
type: security
audience: admin
date: 2026-12-24
---
The manual said that this key moved the users section. The accounts are always kept in `dd128`: another value only took away the protections of that section, so a user with read access to it could list every account of the installation. Any other value now stops the server at start, naming the key. Remove the line from `../private/.env`; an unset or empty key means `dd128`.
