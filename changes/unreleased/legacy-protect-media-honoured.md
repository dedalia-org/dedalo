---
title: A v6-migrated install with `DEDALO_PROTECT_MEDIA_FILES=true` now runs in `private` media mode, as documented.
type: security
audience: admin
date: 2026-11-30
---
The migrated `.env` carries the v6 flag alone. With no `DEDALO_MEDIA_ACCESS_MODE` line the flag was never read, so the install ran in `publication` mode and anonymous visitors could fetch the published records' public-quality media the operator had restricted. The flag is now read whenever the mode key is absent or empty: `true` means `private`, `false` means protection off. A configured `DEDALO_MEDIA_ACCESS_MODE` still wins. See [media protection](./administration/configuration/media_protection.md).
