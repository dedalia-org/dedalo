---
title: A `.env` value followed by a `# comment` on the same line now stops the boot instead of silently reverting to the default.
type: changed
audience: admin
date: 2026-11-30
breaking: true
---
`TRUSTED_PROXY_HOPS=2   # CDN + nginx` used to be read with the comment kept, so the number did not parse and the default (`1`) applied with no message: every client then shared one login throttle. Other tuning keys (`DB_POOL_MAX`, `DB_STATEMENT_TIMEOUT_MS`, `DEDALO_MEDIA_ACCESS_MODE`) failed the same way. The server now refuses to start and names the line and key. **Action:** put each comment on its own line, or quote the value if the `#` is part of it (`KEY="a # b"`). The [production tuning example](./install/production.md#tuning-env) shows the form.
