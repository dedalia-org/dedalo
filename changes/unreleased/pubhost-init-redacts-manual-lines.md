---
title: Publication host: init no longer prints a credential from a vhost it may not edit.
type: security
audience: admin
date: 2026-12-11
---
Before, when a vhost that is not root's (or is group-writable) still held the old manual
guide's lines, init listed each line to remove by hand with its value in clear —
`fastcgi_param DB_PASSWORD …` or `SetEnv DB_PASSWORD …` — in the report, in *needs your
action* and in `--questions`. Those lines are now redacted like every other line init reads
from your files: the line numbers stay, the values are shown as `***`. Redaction also covers
`AuthLDAPBindPassword`, a systemd `Environment=` line, and request or proxy headers with a
credential-shaped name such as `X-Api-Key`.
