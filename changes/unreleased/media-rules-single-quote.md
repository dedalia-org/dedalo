---
title: The nginx media-rule copy refuses a single quote outside a double-quoted string, so the service user can no longer smuggle directives into root's nginx.
type: security
audience: admin
date: 2026-11-30
---
`dedalo-media-rules.sh` (run as root to copy an instance's generated media rules into `/etc/nginx/dedalo/<i>/`) checked each line on its own. nginx opens a single-quoted string at a token's `'` and runs it across lines, so a file whose every line looked like an allowed form could hide an `access_log` to any path or extra `location` blocks from the check, and root's nginx loaded them. The copy now refuses a `'`, and a backslash escape of a space, brace, semicolon or quote, anywhere outside a double-quoted string. Generated files never contain either. If your instance is on nginx, re-run the copy after updating: [refresh the media rules](./install/production.md).
